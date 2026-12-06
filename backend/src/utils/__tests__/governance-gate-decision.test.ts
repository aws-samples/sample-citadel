import * as fc from "fast-check";
import {
  decideGateOutcome,
  type GateOutcome,
} from "../governance-gate-decision";
import type { GovernanceEnforce } from "../governance-flag";

const MODES: GovernanceEnforce[] = ["permissive", "shadow", "strict"];

describe("decideGateOutcome", () => {
  const cases: Array<[GovernanceEnforce, boolean, GateOutcome]> = [
    ["permissive", false, "allow"],
    ["shadow", false, "record"],
    ["strict", false, "reject"],
    ["permissive", true, "allow"],
    ["shadow", true, "allow"],
    ["strict", true, "allow"],
  ];

  test.each(cases)(
    "mode %s, grandfathered %s => %s",
    (mode, grandfathered, expected) => {
      expect(decideGateOutcome(mode, grandfathered)).toBe(expected);
    },
  );

  test("property: a grandfathered subject is allowed in every mode", () => {
    fc.assert(
      fc.property(fc.constantFrom(...MODES), (mode) => {
        expect(decideGateOutcome(mode, true)).toBe("allow");
      }),
    );
  });
});
