/**
 * Cross-language parity of the release content hash (CIT-744).
 *
 * The seeder (arbiter/seedConfig/seed_release.py) writes releases keyed by a
 * Python port of computeReleaseHash. Both languages hash the same shared case
 * table, release-hash-parity-cases.json; add cases there, not here.
 */
import * as fs from "fs";
import * as path from "path";
import { computeReleaseHash } from "../release-hash";
import type { AgentReleaseConstituents } from "../../../types";

interface ParityCase {
  name: string;
  constituents: Record<string, unknown>;
  releaseId: string;
}

const fixture = JSON.parse(
  fs.readFileSync(
    path.join(__dirname, "..", "release-hash-parity-cases.json"),
    "utf8",
  ),
) as { cases: ParityCase[] };

describe("release hash parity with the seeder", () => {
  test("the case table is not empty", () => {
    expect(fixture.cases.length).toBeGreaterThan(0);
  });

  test.each(fixture.cases.map((c) => [c.name, c] as const))(
    "%s",
    (_name, c) => {
      expect(
        computeReleaseHash(
          c.constituents as unknown as AgentReleaseConstituents,
        ),
      ).toBe(c.releaseId);
    },
  );
});
