/**
 * Cross-language parity for the mode-aware grandfathering decision (G27).
 *
 * `decideGrandfathered` (here) and `decide_grandfathered` in
 * arbiter/governance/grandfathering.py are pinned to the SAME shared case
 * table, grandfathering-decision-parity-cases.json. The decision lives
 * outside the PARITY-GUARD region, so the region hashes in
 * grandfathering-parity-cases.json are untouched (asserted below).
 */
import * as fs from "fs";
import * as path from "path";
import {
  CUTOFF_MISSING,
  EFFECTIVE_AT_UNRESOLVED,
  decideGrandfathered,
  isCutoffMissing,
  isGrandfatheredPure,
} from "../is-grandfathered";

interface DecisionCase {
  branch: string;
  description: string;
  mode: string | null;
  createdAt: string | null;
  effectiveAt: string | null;
  expectedGrandfathered: boolean;
  expectedReason: string | null;
}

const UTILS = path.join(__dirname, "..");
const REPO_ROOT = path.join(__dirname, "..", "..", "..", "..");
const fixture: { cases: DecisionCase[] } = JSON.parse(
  fs.readFileSync(
    path.join(UTILS, "grandfathering-decision-parity-cases.json"),
    "utf-8",
  ),
);

describe("grandfathering decision parity: shared fixture cases (TS)", () => {
  test("fixture has unique branch ids and covers every mode", () => {
    const branches = fixture.cases.map((c) => c.branch);
    expect(new Set(branches).size).toBe(branches.length);
    const modes = new Set(fixture.cases.map((c) => c.mode));
    expect(modes.has("permissive")).toBe(true);
    expect(modes.has("shadow")).toBe(true);
    expect(modes.has("strict")).toBe(true);
  });

  test.each(fixture.cases.map((c) => [c.branch, c] as const))(
    "%s",
    (_branch, c) => {
      expect(decideGrandfathered(c.createdAt, c.effectiveAt, c.mode)).toEqual({
        grandfathered: c.expectedGrandfathered,
        reason: c.expectedReason,
      });
    },
  );

  test("the cutoff_missing literal equals the Python constant", () => {
    const py = fs.readFileSync(
      path.join(REPO_ROOT, "arbiter/governance/grandfathering.py"),
      "utf-8",
    );
    const m = py.match(/^CUTOFF_MISSING = "([^"]+)"/m);
    expect(m?.[1]).toBe(CUTOFF_MISSING);
    expect(CUTOFF_MISSING).toBe("cutoff_missing");
  });
});

describe("isCutoffMissing", () => {
  test.each([
    null,
    undefined,
    "",
    "__EMPTY__",
    EFFECTIVE_AT_UNRESOLVED,
    "not-a-date",
    "2026-13-45T00:00:00Z",
    12345,
  ])("is true for %p", (v) => {
    expect(isCutoffMissing(v)).toBe(true);
  });

  test.each([
    "2026-05-15T00:00:00Z",
    "2026-05-15T00:00:00+00:00",
    "2026-05-15T00:00:00.123Z",
    "2026-05-15",
  ])("is false for the usable cutoff %p", (v) => {
    expect(isCutoffMissing(v)).toBe(false);
  });
});

describe("decideGrandfathered leaves the guarded pure rule alone", () => {
  test("the pure rule still grandfathers a null cutoff; only the mode-aware layer withholds it", () => {
    expect(isGrandfatheredPure("2026-05-10T00:00:00Z", null)).toBe(true);
    expect(
      decideGrandfathered("2026-05-10T00:00:00Z", null, "permissive")
        .grandfathered,
    ).toBe(true);
    expect(
      decideGrandfathered("2026-05-10T00:00:00Z", null, "strict").grandfathered,
    ).toBe(false);
  });

  test("the PARITY-GUARD region hashes are the pinned values (the G27 change did not touch them)", () => {
    const pinned = JSON.parse(
      fs.readFileSync(
        path.join(UTILS, "grandfathering-parity-cases.json"),
        "utf-8",
      ),
    ).regionHashes;
    expect(pinned.ts.sha256).toBe(
      "291d8c808e03c0376ad3c574ac99ad63bec9fd0e5d6c0d22d4b5e5abb7b3c0d3",
    );
    expect(pinned.python.sha256).toBe(
      "f3291043ba6818b26efa89030290644a2199247796f3ef2f9fc1aefc083e0ac2",
    );
  });
});
