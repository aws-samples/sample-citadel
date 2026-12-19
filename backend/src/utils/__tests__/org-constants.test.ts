/**
 * org-constants.test.ts — tests for the single shared source of the
 * "All Organizations" system-shared sentinel (PR-3, Continuum CRITICAL
 * blank-orgId-as-wildcard fix).
 */
import * as fs from "fs";
import * as path from "path";
import {
  ALL_ORGS,
  RESERVED_ORG_NAMES,
  SYSTEM_ORG,
  isReservedOrgName,
  isSystemOrg,
} from "../org-constants";

describe("org-constants", () => {
  test("ALL_ORGS is the canonical sentinel string", () => {
    expect(ALL_ORGS).toBe("All Organizations");
  });

  describe("isSystemOrg", () => {
    test("returns true for ALL_ORGS", () => {
      expect(isSystemOrg(ALL_ORGS)).toBe(true);
    });

    test("returns false for a blank string (fail-closed — no alias)", () => {
      expect(isSystemOrg("")).toBe(false);
    });

    test("returns false for undefined (absent orgId)", () => {
      expect(isSystemOrg(undefined)).toBe(false);
    });

    test("returns false for a tenant org id", () => {
      expect(isSystemOrg("org-A")).toBe(false);
    });

    test("returns false for a near-miss string that is not the exact sentinel", () => {
      expect(isSystemOrg("all organizations")).toBe(false);
      expect(isSystemOrg("All Organizations ")).toBe(false);
    });
  });

  describe("reserved organisation names (CIT-880)", () => {
    test("SYSTEM_ORG is the owner of the shared seeded records", () => {
      expect(SYSTEM_ORG).toBe("system");
    });

    test("the one list holds the all-organisations sentinel and the system organisation", () => {
      expect([...RESERVED_ORG_NAMES].sort()).toEqual(
        [ALL_ORGS, SYSTEM_ORG].sort(),
      );
    });

    test.each([
      "system",
      "System",
      "SYSTEM",
      " system ",
      "\tsystem\n",
      "All Organizations",
      "all organizations",
      "  ALL   ORGANIZATIONS ",
    ])("isReservedOrgName refuses %j", (name) => {
      expect(isReservedOrgName(name)).toBe(true);
    });

    test.each([
      "Acme",
      "systems",
      "system admin",
      "sys tem",
      "my system",
      "All Organizations Inc",
      "",
      "   ",
    ])("isReservedOrgName accepts the ordinary name %j", (name) => {
      expect(isReservedOrgName(name)).toBe(false);
    });

    test.each([undefined, null, 42, {}, []])(
      "isReservedOrgName is false for the non-string %j",
      (value) => {
        expect(isReservedOrgName(value)).toBe(false);
      },
    );

    test("the resolvers and the audit read the shared constant, not their own literal", () => {
      const stripComments = (src: string) =>
        src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
      for (const rel of [
        "lambda/workflow-resolver.ts",
        "lambda/execution-resolver.ts",
        "utils/platform-admin-audit.ts",
      ]) {
        const code = stripComments(
          fs.readFileSync(path.join(__dirname, "../..", rel), "utf8"),
        );
        expect({ file: rel, literal: /["']system["']/.test(code) }).toEqual({
          file: rel,
          literal: false,
        });
      }
    });
  });
});
