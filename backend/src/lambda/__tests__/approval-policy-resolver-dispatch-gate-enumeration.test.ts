/**
 * Enumeration-completeness guard for approval-policy-resolver.ts's dispatch
 * switch (CIT-031). Same family as governance-ui-resolver- and
 * tool-approval-resolver-dispatch-gate-enumeration: the operation list is
 * derived from the handler's REAL `switch (fieldName)` (never a hand-kept
 * array), every case must be classified, and each gate is verified
 * structurally with the TypeScript AST, so a gate named only in a comment or
 * a string literal does not count.
 *
 * Decision d13e33a0 D4 is pinned here: the two mutations take the ADMIN-only
 * gate and the read takes the admin-or-architect gate. A mutation that calls
 * the read gate instead (an architect could then write the rules that bind
 * them) fails "write ops use the admin-only gate and not the read gate".
 *
 * The bite is ordering: every gate and the org checks precede the first table
 * or ledger side effect, and the audit row precedes the first write.
 */
import * as fs from "fs";
import * as path from "path";
import * as ts from "typescript";
import {
  collectCalls,
  callReceivesStringLiteral,
  containsThrow,
  extractDispatch,
  findDispatchSwitch,
  findHandlerArrowBody,
  findTopLevelFunction,
  functionBody,
  parseSource,
  walk,
} from "./fixtures/dispatch-gate-ast-helpers";

const HANDLER_PATH = path.join(__dirname, "..", "approval-policy-resolver.ts");

type GateFn = "assertCanRead" | "assertCanWrite";

const GATED_OPS: Record<string, { fn: string; gate: GateFn }> = {
  listApprovalPolicies: { fn: "listApprovalPolicies", gate: "assertCanRead" },
  putApprovalPolicy: { fn: "putApprovalPolicy", gate: "assertCanWrite" },
  deleteApprovalPolicy: { fn: "deleteApprovalPolicy", gate: "assertCanWrite" },
};
const EXEMPT_OPS: Record<string, string> = {};

/** Calls that touch the table or the ledger. */
const SIDE_EFFECTS = new Set([
  "docClient.send",
  "getRow",
  "countRows",
  "auditChange",
  "writeAuditRow",
]);

describe("approval-policy-resolver — dispatch enumeration completeness", () => {
  const source = fs.readFileSync(HANDLER_PATH, "utf-8");
  const sf = parseSource(source, "approval-policy-resolver.ts");
  const handlerBody = findHandlerArrowBody(sf);
  const sw = findDispatchSwitch(handlerBody);
  const dispatch = extractDispatch(sw);
  const fieldNames = Array.from(dispatch.cases.keys());

  const bodyOf = (name: string) => functionBody(findTopLevelFunction(sf, name));
  const callsIn = (name: string) => collectCalls(bodyOf(name), sf);
  const first = (
    calls: { callee: string; start: number }[],
    pred: (c: string) => boolean,
  ) => {
    const hits = calls.filter((c) => pred(c.callee)).map((c) => c.start);
    return hits.length ? Math.min(...hits) : -1;
  };

  test("the dispatch has the three operations (parser sanity check)", () => {
    expect(fieldNames.sort()).toEqual(
      [
        "deleteApprovalPolicy",
        "listApprovalPolicies",
        "putApprovalPolicy",
      ].sort(),
    );
  });

  test("every dispatch case is accounted for", () => {
    const unaccounted = fieldNames.filter(
      (c) => !(c in GATED_OPS) && !(c in EXEMPT_OPS),
    );
    expect(unaccounted).toEqual([]);
  });

  test("no classification entry names a case that is not in the dispatch", () => {
    const known = new Set(fieldNames);
    expect(
      [...Object.keys(GATED_OPS), ...Object.keys(EXEMPT_OPS)].filter(
        (k) => !known.has(k),
      ),
    ).toEqual([]);
  });

  test("there are no exempt ops: every operation is gated", () => {
    expect(Object.keys(EXEMPT_OPS)).toEqual([]);
  });

  test("an unknown field fails closed: the default clause throws", () => {
    expect(dispatch.hasDefault).toBe(true);
    expect(containsThrow(dispatch.defaultClause!)).toBe(true);
  });

  test.each(Object.entries(GATED_OPS))(
    "case %s calls its handler function",
    (op, { fn }) => {
      const clause = dispatch.cases.get(op)!;
      const calls = collectCalls(clause, sf).map((c) => c.callee);
      expect(calls).toContain(fn);
    },
  );

  describe("gate helpers", () => {
    test("assertCanWrite throws unless isAdminFromEvent(event)", () => {
      const body = bodyOf("assertCanWrite");
      let negatedGateThrows = false;
      walk(body, (n) => {
        if (
          ts.isIfStatement(n) &&
          ts.isPrefixUnaryExpression(n.expression) &&
          n.expression.operator === ts.SyntaxKind.ExclamationToken &&
          ts.isCallExpression(n.expression.operand) &&
          n.expression.operand.expression.getText(sf) === "isAdminFromEvent" &&
          containsThrow(n.thenStatement)
        ) {
          negatedGateThrows = true;
        }
      });
      expect(negatedGateThrows).toBe(true);
    });

    test("assertCanWrite consults no role other than admin", () => {
      const calls = callsIn("assertCanWrite").map((c) => c.callee);
      expect(calls).not.toContain("hasRoleFromEvent");
    });

    test("assertCanRead admits admin and the architect role only, and throws otherwise", () => {
      const calls = callsIn("assertCanRead");
      expect(calls.some((c) => c.callee === "isAdminFromEvent")).toBe(true);
      const roleChecks = calls.filter((c) => c.callee === "hasRoleFromEvent");
      expect(roleChecks).toHaveLength(1);
      expect(callReceivesStringLiteral(roleChecks[0].node, "architect")).toBe(
        true,
      );
      expect(containsThrow(bodyOf("assertCanRead"))).toBe(true);
    });

    test("assertSameOrg throws when the requested org differs from the caller's", () => {
      const body = bodyOf("assertSameOrg");
      let rejects = false;
      walk(body, (n) => {
        if (
          ts.isIfStatement(n) &&
          ts.isBinaryExpression(n.expression) &&
          n.expression.operatorToken.kind ===
            ts.SyntaxKind.ExclamationEqualsEqualsToken &&
          n.expression.getText(sf).includes("requested") &&
          n.expression.getText(sf).includes("callerOrgId") &&
          containsThrow(n.thenStatement)
        ) {
          rejects = true;
        }
      });
      expect(rejects).toBe(true);
    });

    test("callerOrg derives the org from the token and throws when it is absent", () => {
      const calls = callsIn("callerOrg").map((c) => c.callee);
      expect(calls).toContain("extractOrgFromEvent");
      expect(containsThrow(bodyOf("callerOrg"))).toBe(true);
    });
  });

  describe.each(Object.entries(GATED_OPS))("%s", (op, { fn, gate }) => {
    const other: GateFn =
      gate === "assertCanRead" ? "assertCanWrite" : "assertCanRead";

    test(`calls ${gate} with the event`, () => {
      const calls = callsIn(fn).filter((c) => c.callee === gate);
      expect(calls).toHaveLength(1);
      expect(calls[0].node.arguments.map((a) => a.getText(sf))).toEqual([
        "event",
      ]);
    });

    if (gate === "assertCanWrite") {
      test("write ops use the admin-only gate and not the read gate", () => {
        expect(callsIn(fn).map((c) => c.callee)).not.toContain(other);
      });
    }

    test("derives the caller org and checks the requested org against it", () => {
      const calls = callsIn(fn).map((c) => c.callee);
      expect(calls).toContain("callerOrg");
      expect(calls).toContain("assertSameOrg");
    });

    test("the gate and both org checks precede the first table or ledger side effect (bite: ordering)", () => {
      const calls = callsIn(fn);
      const firstEffect = first(calls, (c) => SIDE_EFFECTS.has(c));
      expect(firstEffect).toBeGreaterThan(-1);
      for (const name of [gate, "callerOrg", "assertSameOrg"]) {
        const at = first(calls, (c) => c === name);
        expect(at).toBeGreaterThan(-1);
        expect(at).toBeLessThan(firstEffect);
      }
    });

    if (gate === "assertCanWrite") {
      test("the audit row precedes the first direct table write (fail-closed audit-before-change)", () => {
        const calls = callsIn(fn);
        const audit = first(calls, (c) => c === "auditChange");
        const write = first(calls, (c) => c === "docClient.send");
        expect(audit).toBeGreaterThan(-1);
        expect(write).toBeGreaterThan(-1);
        expect(audit).toBeLessThan(write);
      });
    }
  });

  test("the audit call is not wrapped in a catch that would swallow a ledger failure", () => {
    for (const fn of ["putApprovalPolicy", "deleteApprovalPolicy"]) {
      const body = bodyOf(fn);
      const swallowed: string[] = [];
      walk(body, (n) => {
        if (!ts.isTryStatement(n) || !n.catchClause) return;
        const tryCalls = collectCalls(n.tryBlock, sf).map((c) => c.callee);
        if (tryCalls.includes("auditChange")) swallowed.push(fn);
      });
      expect(swallowed).toEqual([]);
    }
  });
});
