/**
 * Enumeration-completeness guard for organization-resolver.ts's dispatch
 * switch (finding 41c1cd9b — completes the dispatch gate-enumeration
 * family). Modeled on model-config-resolver-dispatch-gate-enumeration
 * .test.ts via the shared AST helpers
 * (fixtures/dispatch-gate-ast-helpers.ts).
 *
 * Classification — ops are either ADMIN_GATED (requireAdmin) or
 * MEMBER_GATED (org-membership check). createOrganization /
 * deleteOrganization / updateTagPolicy are platform-administration writes.
 * getTagPolicy is a member-gated read (any authenticated org member or
 * admin). The admin gates run IN THE CASE CLAUSE (requireAdmin on an
 * authContext resolved inside the try/case, per finding c79cd4f6, so a
 * derivation exception surfaces as a refusal, never as an unhandled crash
 * mistaken for "allow") and the delegate is only called after it.
 * requireAdmin itself refuses unless the derived roles include "admin"
 * (real if/throw, pinned below); deriveRoles-based derivation means a
 * failed identity parse yields no roles → refusal (fail closed).
 *
 * getTagPolicy delegates membership checking to the callee (getTagPolicy
 * function), which uses isAdminFromEvent + extractOrgFromEvent to verify
 * the caller is either admin or a member of the target org.
 */
import * as fs from "fs";
import * as path from "path";
import * as ts from "typescript";
import {
  callReceivesIdentifier,
  collectCalls,
  containsThrow,
  extractDispatch,
  findDispatchSwitch,
  findHandlerArrowBody,
  findTopLevelFunction,
  functionBody,
  parseSource,
} from "./fixtures/dispatch-gate-ast-helpers";

const HANDLER_PATH = path.join(__dirname, "..", "organization-resolver.ts");

/** Admin-gated ops: requireAdmin is called in the dispatch case clause. */
const ADMIN_GATED_OPS: Record<string, { fn: string }> = {
  createOrganization: { fn: "createOrganization" },
  deleteOrganization: { fn: "deleteOrganization" },
  setOrganizationEnforcementMode: { fn: "setOrganizationEnforcementMode" },
  setOrganizationTrustedAccounts: { fn: "setOrganizationTrustedAccounts" },
  setOrganizationTrustedRoleArns: { fn: "setOrganizationTrustedRoleArns" },
  // Tenant-agnostic secret-adjacent read: admin-only (the id is written into
  // the customer's trust policy by an admin).
  organizationExternalId: { fn: "organizationExternalId" },
  externalId: { fn: "organizationExternalId" },
  // Returns the id inside the trust policy document: same admin-only gate.
  organizationTrustPolicy: { fn: "organizationTrustPolicy" },
};

/**
 * Own-organisation settings an org-admin may change (CIT-567 slice 2). The
 * case clause calls requireAdminOrOrgAdmin (role gate) then
 * assertLiveAuthority, and the delegate calls assertCallerMayAdministerOrg
 * (the organisation confinement) BEFORE its first DynamoDB write.
 * Organisation create/delete, enforcement mode, trusted accounts, external id
 * and trust policy stay platform-admin only (ADMIN_GATED_OPS).
 */
const ORG_ADMIN_ACCEPTING_OPS: Record<string, { fn: string }> = {
  updateTagPolicy: { fn: "updateTagPolicy" },
};

/**
 * Member-gated ops: access control delegated to the callee (the callee
 * checks isAdminFromEvent + extractOrgFromEvent internally).
 */
const MEMBER_GATED_OPS: Record<string, { fn: string }> = {
  getTagPolicy: { fn: "getTagPolicy" },
};

/** All classified ops — union of admin-gated and member-gated. */
const ALL_OPS: Record<string, { fn: string }> = {
  ...ADMIN_GATED_OPS,
  ...ORG_ADMIN_ACCEPTING_OPS,
  ...MEMBER_GATED_OPS,
};

describe("organization-resolver — dispatch enumeration completeness", () => {
  const source = fs.readFileSync(HANDLER_PATH, "utf-8");
  const sf = parseSource(source, "organization-resolver.ts");
  const handlerBody = findHandlerArrowBody(sf);
  const dispatch = extractDispatch(findDispatchSwitch(handlerBody));
  const caseNames = Array.from(dispatch.cases.keys());

  test("the dispatch switch actually has cases to check (sanity check on the parser itself)", () => {
    expect(caseNames.length).toBeGreaterThanOrEqual(2);
    expect(caseNames).toEqual(
      expect.arrayContaining(["createOrganization", "deleteOrganization"]),
    );
  });

  test("every dispatch case is accounted for in the classification tables", () => {
    const unaccounted = caseNames.filter((c) => !(c in ALL_OPS));
    expect(unaccounted).toEqual([]);
  });

  test("no classification entry references a case that no longer exists in the switch", () => {
    const known = new Set(caseNames);
    const stale = Object.keys(ALL_OPS).filter((k) => !known.has(k));
    expect(stale).toEqual([]);
  });

  test("the classification tables cover exactly the dispatch surface", () => {
    expect(Object.keys(ALL_OPS).length).toBe(caseNames.length);
  });

  test("the dispatch default clause throws on unknown fields (fails closed)", () => {
    expect(dispatch.hasDefault).toBe(true);
    expect(containsThrow(dispatch.defaultClause as ts.Node)).toBe(true);
  });

  test("requireAdmin itself refuses unless roles include 'admin' (real if/throw, not prose)", () => {
    const body = functionBody(findTopLevelFunction(sf, "requireAdmin"));
    let failClosed = false;
    const visit = (n: ts.Node): void => {
      if (
        ts.isIfStatement(n) &&
        ts.isPrefixUnaryExpression(n.expression) &&
        n.expression.operator === ts.SyntaxKind.ExclamationToken &&
        /roles.*includes\(\s*"admin"\s*\)/.test(
          n.expression.operand.getText(sf),
        ) &&
        containsThrow(n.thenStatement)
      ) {
        failClosed = true;
      }
      n.forEachChild(visit);
    };
    visit(body);
    expect(failClosed).toBe(true);
  });

  describe.each(Object.entries(ADMIN_GATED_OPS))(
    "ADMIN_GATED_OPS['%s'] (admin-gated in the case clause)",
    (fieldName, meta) => {
      test(`case '${fieldName}' derives authContext from the event and calls requireAdmin(authContext, ...)`, () => {
        const clause = dispatch.cases.get(fieldName);
        expect(clause).toBeDefined();
        const calls = collectCalls(clause as ts.Node, sf);
        expect(calls.some((c) => c.callee === "authContextFromEvent")).toBe(
          true,
        );
        const gates = calls.filter((c) => c.callee === "requireAdmin");
        expect(gates.length).toBeGreaterThanOrEqual(1);
        expect(
          gates.some((c) => callReceivesIdentifier(c.node, "authContext")),
        ).toBe(true);
      });

      test(`the requireAdmin gate precedes the ${meta.fn} delegate call (bite: ordering)`, () => {
        const clause = dispatch.cases.get(fieldName);
        const calls = collectCalls(clause as ts.Node, sf);
        const gates = calls.filter((c) => c.callee === "requireAdmin");
        const targets = calls.filter((c) => c.callee === meta.fn);
        expect(gates.length).toBeGreaterThanOrEqual(1);
        expect(targets.length).toBeGreaterThanOrEqual(1);
        expect(Math.min(...gates.map((c) => c.start))).toBeLessThan(
          Math.min(...targets.map((c) => c.start)),
        );
      });
    },
  );

  describe.each(Object.entries(ADMIN_GATED_OPS))(
    "ADMIN_GATED_OPS['%s'] (live authority check, CIT-463)",
    (fieldName, meta) => {
      test(`case '${fieldName}' awaits assertLiveAuthority(event) after requireAdmin and before ${meta.fn}`, () => {
        const clause = dispatch.cases.get(fieldName);
        expect(clause).toBeDefined();
        const calls = collectCalls(clause as ts.Node, sf);
        const gates = calls.filter((c) => c.callee === "requireAdmin");
        const live = calls.filter((c) => c.callee === "assertLiveAuthority");
        const targets = calls.filter((c) => c.callee === meta.fn);
        expect(live).toHaveLength(1);
        expect(callReceivesIdentifier(live[0].node, "event")).toBe(true);
        expect(ts.isAwaitExpression(live[0].node.parent)).toBe(true);
        expect(Math.min(...gates.map((c) => c.start))).toBeLessThan(
          live[0].start,
        );
        expect(live[0].start).toBeLessThan(
          Math.min(...targets.map((c) => c.start)),
        );
      });
    },
  );

  describe.each(Object.entries(ORG_ADMIN_ACCEPTING_OPS))(
    "ORG_ADMIN_ACCEPTING_OPS['%s'] (CIT-567 slice 2)",
    (fieldName, meta) => {
      test(`case '${fieldName}' calls requireAdminOrOrgAdmin(authContext, ...), then awaits assertLiveAuthority(event), then ${meta.fn}`, () => {
        const clause = dispatch.cases.get(fieldName);
        expect(clause).toBeDefined();
        const calls = collectCalls(clause as ts.Node, sf);
        expect(calls.some((c) => c.callee === "authContextFromEvent")).toBe(
          true,
        );
        // A bare requireAdmin would lock org-admins out; none may remain.
        expect(calls.some((c) => c.callee === "requireAdmin")).toBe(false);
        const gates = calls.filter(
          (c) => c.callee === "requireAdminOrOrgAdmin",
        );
        const live = calls.filter((c) => c.callee === "assertLiveAuthority");
        const targets = calls.filter((c) => c.callee === meta.fn);
        expect(gates.length).toBeGreaterThanOrEqual(1);
        expect(
          gates.some((c) => callReceivesIdentifier(c.node, "authContext")),
        ).toBe(true);
        expect(live).toHaveLength(1);
        expect(callReceivesIdentifier(live[0].node, "event")).toBe(true);
        expect(Math.min(...gates.map((c) => c.start))).toBeLessThan(
          live[0].start,
        );
        expect(live[0].start).toBeLessThan(
          Math.min(...targets.map((c) => c.start)),
        );
      });

      test(`${meta.fn} calls assertCallerMayAdministerOrg(event, ...) before its first docClient.send (zero writes on refusal)`, () => {
        const body = functionBody(findTopLevelFunction(sf, meta.fn));
        const calls = collectCalls(body, sf);
        const confine = calls.filter(
          (c) => c.callee === "assertCallerMayAdministerOrg",
        );
        const sends = calls.filter((c) => c.callee === "docClient.send");
        expect(confine).toHaveLength(1);
        expect(callReceivesIdentifier(confine[0].node, "event")).toBe(true);
        // The only send allowed before it is the read that resolves the
        // organisation name (resolveOrgName is a separate function, so none).
        expect(sends.length).toBeGreaterThanOrEqual(1);
        expect(confine[0].start).toBeLessThan(
          Math.min(...sends.map((c) => c.start)),
        );
      });
    },
  );

  test("requireAdminOrOrgAdmin accepts exactly 'admin' and 'org-admin' and throws otherwise", () => {
    const body = functionBody(
      findTopLevelFunction(sf, "requireAdminOrOrgAdmin"),
    );
    const text = body.getText(sf);
    expect(text).toMatch(/includes\(\s*"admin"\s*\)/);
    expect(text).toMatch(/includes\(\s*"org-admin"\s*\)/);
    expect(containsThrow(body)).toBe(true);
  });

  describe.each(Object.entries(MEMBER_GATED_OPS))(
    "MEMBER_GATED_OPS['%s'] (claim-based read, no live check)",
    (fieldName) => {
      test(`case '${fieldName}' does not call assertLiveAuthority`, () => {
        const clause = dispatch.cases.get(fieldName);
        const calls = collectCalls(clause as ts.Node, sf);
        expect(calls.some((c) => c.callee === "assertLiveAuthority")).toBe(
          false,
        );
      });
    },
  );

  describe.each(Object.entries(MEMBER_GATED_OPS))(
    "MEMBER_GATED_OPS['%s'] (member-gated, access control in callee)",
    (fieldName, meta) => {
      test(`case '${fieldName}' delegates to ${meta.fn}`, () => {
        const clause = dispatch.cases.get(fieldName);
        expect(clause).toBeDefined();
        const calls = collectCalls(clause as ts.Node, sf);
        const targets = calls.filter((c) => c.callee === meta.fn);
        expect(targets.length).toBeGreaterThanOrEqual(1);
      });
    },
  );
});
