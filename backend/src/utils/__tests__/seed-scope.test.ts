/**
 * seed-scope.ts — the all-organisations release scope is written by the
 * seeder alone (CIT-744).
 */
import { ALL_ORGS } from "../org-constants";
import {
  SEED_SCOPE_ORG_ID,
  assertNotSeedScope,
  isSeedScope,
} from "../seed-scope";

describe("seed scope", () => {
  test("is the all-organisations sentinel", () => {
    expect(SEED_SCOPE_ORG_ID).toBe(ALL_ORGS);
    expect(SEED_SCOPE_ORG_ID).toBe("All Organizations");
  });

  test("isSeedScope is true for the exact sentinel only", () => {
    expect(isSeedScope("All Organizations")).toBe(true);
    expect(isSeedScope("all organizations")).toBe(false);
    expect(isSeedScope("All Organizations ")).toBe(false);
    expect(isSeedScope("org-1")).toBe(false);
    expect(isSeedScope("")).toBe(false);
    expect(isSeedScope(undefined)).toBe(false);
    expect(isSeedScope(null)).toBe(false);
  });

  test("assertNotSeedScope throws a SecurityError naming the operation for the sentinel", () => {
    expect(() =>
      assertNotSeedScope("All Organizations", "cut a release"),
    ).toThrow(/^SecurityError: .*cut a release.*all-organisations/s);
  });

  test("assertNotSeedScope returns for a tenant organisation", () => {
    expect(() => assertNotSeedScope("org-1", "cut a release")).not.toThrow();
  });
});
