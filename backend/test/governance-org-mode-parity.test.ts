/**
 * Parity test: per-organisation governance enforcement mode (TypeScript side).
 *
 * Reads backend/test/fixtures/governance-org-mode-parity.json, which is also
 * consumed by arbiter/governance/__tests__/test_hierarchy_org_mode.py. Both
 * runtimes must produce the same result for every row.
 */
import * as fs from "fs";
import * as path from "path";
import {
  effectiveEnforcementMode,
  effectiveGrandfatheringCutoff,
} from "../src/utils/governance-flag";
import { EFFECTIVE_AT_UNRESOLVED } from "../src/utils/is-grandfathered";

interface ModeRow {
  deployment: "permissive" | "shadow" | "strict";
  orgOverride: string | null;
  expected: string;
}
interface CutoffRow {
  deployment: string | null;
  org: string | null;
  expected: string | null;
}
interface Fixture {
  unresolvedCutoff: string;
  modes: ModeRow[];
  cutoffs: CutoffRow[];
}

const fixture: Fixture = JSON.parse(
  fs.readFileSync(
    path.join(__dirname, "fixtures", "governance-org-mode-parity.json"),
    "utf8",
  ),
);

describe("per-organisation enforcement mode parity fixture", () => {
  test("fixture sentinel equals the TypeScript sentinel", () => {
    expect(fixture.unresolvedCutoff).toBe(EFFECTIVE_AT_UNRESOLVED);
  });

  test("fixture covers the full 3x3 deployment/override table", () => {
    const modes = ["permissive", "shadow", "strict"];
    for (const d of modes) {
      for (const o of modes) {
        expect(
          fixture.modes.some((r) => r.deployment === d && r.orgOverride === o),
        ).toBe(true);
      }
    }
  });

  test.each(
    fixture.modes.map((r) => [r.deployment, r.orgOverride, r.expected]),
  )(
    "effectiveEnforcementMode(%s, %s) -> %s",
    (deployment, orgOverride, expected) => {
      expect(
        effectiveEnforcementMode(
          deployment as ModeRow["deployment"],
          orgOverride as string | null,
        ),
      ).toBe(expected);
    },
  );

  test.each(fixture.cutoffs.map((r) => [r.deployment, r.org, r.expected]))(
    "effectiveGrandfatheringCutoff(%s, %s) -> %s",
    (deployment, org, expected) => {
      expect(
        effectiveGrandfatheringCutoff(
          deployment as string | null,
          org as string | null,
        ),
      ).toBe(expected);
    },
  );
});
