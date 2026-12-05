/**
 * Pure decision helper behind org-confined administration (CIT-567 slice 2):
 * `mayAdministerOrg`, plus the async `assertCallerMayAdministerOrg` and the
 * `isOrgAdminFromEvent` derivation.
 */
import * as fc from "fast-check";
import {
  assertCallerMayAdministerOrg,
  isAdminTierRole,
  isOrgAdminFromEvent,
  mayAdministerOrg,
} from "../auth";
import { CrossOrgAccessError, isAdminFromEvent } from "../auth-event";

type CallerRole = "viewer" | "developer" | "architect" | "org-admin" | "admin";
type TargetRole =
  | "viewer"
  | "developer"
  | "architect"
  | "project_manager"
  | "org-admin"
  | "admin";

const callerRoleArb = fc.constantFrom<CallerRole>(
  "viewer",
  "developer",
  "architect",
  "org-admin",
  "admin",
);
const targetRoleArb = fc.constantFrom<TargetRole>(
  "viewer",
  "developer",
  "architect",
  "project_manager",
  "org-admin",
  "admin",
);
// Organisations: a small pool so equality is hit often, plus the unusable ones.
const orgArb = fc.constantFrom<string | null | undefined>(
  "Org A",
  "Org B",
  "Org C",
  "",
  null,
  undefined,
);

const usable = (o: string | null | undefined): o is string =>
  typeof o === "string" && o.length > 0;

describe("mayAdministerOrg (property tests)", () => {
  test("a caller that is neither admin nor org-admin is never allowed", () => {
    fc.assert(
      fc.property(
        callerRoleArb.filter((r) => r !== "admin" && r !== "org-admin"),
        orgArb,
        orgArb,
        targetRoleArb,
        (callerRole, callerOrg, targetOrg, targetRole) =>
          mayAdministerOrg({ callerRole, callerOrg, targetOrg, targetRole }) ===
          false,
      ),
      { numRuns: 500 },
    );
  });

  test("an org-admin is allowed iff both orgs are usable and equal and the target role is below admin and org-admin", () => {
    fc.assert(
      fc.property(
        orgArb,
        orgArb,
        targetRoleArb,
        (callerOrg, targetOrg, targetRole) => {
          const expected =
            usable(callerOrg) &&
            usable(targetOrg) &&
            callerOrg === targetOrg &&
            targetRole !== "admin" &&
            targetRole !== "org-admin";
          return (
            mayAdministerOrg({
              callerRole: "org-admin",
              callerOrg,
              targetOrg,
              targetRole,
            }) === expected
          );
        },
      ),
      { numRuns: 1000 },
    );
  });

  test("a platform admin is always allowed", () => {
    fc.assert(
      fc.property(
        orgArb,
        orgArb,
        targetRoleArb,
        (callerOrg, targetOrg, targetRole) =>
          mayAdministerOrg({
            callerRole: "admin",
            callerOrg,
            targetOrg,
            targetRole,
          }) === true,
      ),
      { numRuns: 500 },
    );
  });

  test("an org-admin is refused on a null, undefined or empty organisation on either side", () => {
    fc.assert(
      fc.property(
        orgArb,
        orgArb,
        targetRoleArb,
        (callerOrg, targetOrg, targetRole) => {
          fc.pre(!usable(callerOrg) || !usable(targetOrg));
          return (
            mayAdministerOrg({
              callerRole: "org-admin",
              callerOrg,
              targetOrg,
              targetRole,
            }) === false
          );
        },
      ),
      { numRuns: 500 },
    );
  });

  test("an org-admin is refused when the organisations differ, whatever the role", () => {
    fc.assert(
      fc.property(
        targetRoleArb,
        (targetRole) =>
          mayAdministerOrg({
            callerRole: "org-admin",
            callerOrg: "Org A",
            targetOrg: "Org B",
            targetRole,
          }) === false,
      ),
    );
  });

  test("decisions are deterministic", () => {
    fc.assert(
      fc.property(
        callerRoleArb,
        orgArb,
        orgArb,
        targetRoleArb,
        (callerRole, callerOrg, targetOrg, targetRole) => {
          const input = { callerRole, callerOrg, targetOrg, targetRole };
          return mayAdministerOrg(input) === mayAdministerOrg({ ...input });
        },
      ),
      { numRuns: 300 },
    );
  });

  test("an unknown or missing caller role is refused", () => {
    for (const callerRole of [
      undefined,
      null,
      "",
      "Admin",
      "ADMIN",
      "org_admin",
    ]) {
      expect(
        mayAdministerOrg({
          callerRole,
          callerOrg: "Org A",
          targetOrg: "Org A",
          targetRole: "developer",
        }),
      ).toBe(false);
    }
  });

  test("an org-admin with no target role (undefined) is treated as below the tier when the orgs match", () => {
    expect(
      mayAdministerOrg({
        callerRole: "org-admin",
        callerOrg: "Org A",
        targetOrg: "Org A",
        targetRole: undefined,
      }),
    ).toBe(true);
  });
});

describe("isAdminTierRole", () => {
  test.each(["admin", "org-admin"])("%s is at or above the tier", (r) => {
    expect(isAdminTierRole(r)).toBe(true);
  });
  test.each([
    "developer",
    "architect",
    "project_manager",
    "Admin",
    "",
    null,
    7,
  ])("%j is below the tier", (r) => {
    expect(isAdminTierRole(r)).toBe(false);
  });
});

describe("isOrgAdminFromEvent", () => {
  const e = (groups: unknown) => ({ identity: { "cognito:groups": groups } });
  test("exact group match only", () => {
    expect(isOrgAdminFromEvent(e(["org-admin"]))).toBe(true);
    expect(isOrgAdminFromEvent(e("developer, org-admin"))).toBe(true);
    for (const g of [
      "org_admin",
      "Org-Admin",
      "orgadmin",
      "admin",
      "org-admin2",
    ]) {
      expect(isOrgAdminFromEvent(e([g]))).toBe(false);
    }
  });
  test("custom:role and a missing identity grant nothing", () => {
    expect(
      isOrgAdminFromEvent({ identity: { "custom:role": "org-admin" } }),
    ).toBe(false);
    expect(isOrgAdminFromEvent(undefined)).toBe(false);
    expect(isOrgAdminFromEvent({})).toBe(false);
  });
  test("org-admin does not widen isAdminFromEvent", () => {
    expect(isAdminFromEvent(e(["org-admin"]))).toBe(false);
  });
});

describe("assertCallerMayAdministerOrg", () => {
  const ev = (groups: string[], org?: string) => ({
    identity: {
      "cognito:groups": groups,
      ...(org ? { "custom:organization": org } : {}),
    },
  });

  test("platform admin passes for any target, even an unusable one", async () => {
    for (const t of ["Org A", "Org B", "", null, undefined]) {
      await expect(
        assertCallerMayAdministerOrg(ev(["admin"]), t),
      ).resolves.toBeUndefined();
    }
  });

  test("org-admin passes only for the organisation in its own claim", async () => {
    await expect(
      assertCallerMayAdministerOrg(ev(["org-admin"], "Org A"), "Org A"),
    ).resolves.toBeUndefined();
    for (const t of ["Org B", "org a", "Org A ", "", null, undefined]) {
      await expect(
        assertCallerMayAdministerOrg(ev(["org-admin"], "Org A"), t),
      ).rejects.toBeInstanceOf(CrossOrgAccessError);
    }
  });

  test("org-admin with no organisation claim is refused", async () => {
    await expect(
      assertCallerMayAdministerOrg(ev(["org-admin"]), "Org A"),
    ).rejects.toBeInstanceOf(CrossOrgAccessError);
  });

  test("any other role, or no role, is refused even for its own organisation", async () => {
    for (const g of [["developer"], ["architect"], ["project_manager"], []]) {
      await expect(
        assertCallerMayAdministerOrg(ev(g, "Org A"), "Org A"),
      ).rejects.toBeInstanceOf(CrossOrgAccessError);
    }
  });

  test("the refusal message does not reveal the target organisation", async () => {
    await expect(
      assertCallerMayAdministerOrg(ev(["org-admin"], "Org A"), "Secret Org"),
    ).rejects.toThrow(/^Access denied$/);
  });
});
