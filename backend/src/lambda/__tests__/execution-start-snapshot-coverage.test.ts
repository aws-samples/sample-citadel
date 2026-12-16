/**
 * Entry-point guard (CIT-840): every backend file that emits
 * `execution.start.requested` writes the execution row, and the step runner
 * follows the workflow snapshots on that row. A row written without them
 * makes the run follow live edits made after the PUBLISHED check.
 *
 * Same style as run-id-entry-point-coverage.test.ts: a registry, a per-file
 * assertion, and a meta-test that discovers the emitters by grep, so a new
 * path that starts runs fails here until it is pinned and listed in PINNED.
 */
import { readFileSync, readdirSync } from "fs";
import { join, relative } from "path";

const LAMBDA_DIR = join(__dirname, "..");

function lambdaSources(dir: string = LAMBDA_DIR): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (entry.isDirectory()) {
      return entry.name === "__tests__" || entry.name === "node_modules"
        ? []
        : lambdaSources(join(dir, entry.name));
    }
    return entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts")
      ? [relative(LAMBDA_DIR, join(dir, entry.name))]
      : [];
  });
}

function readSource(relPath: string): string {
  return readFileSync(join(LAMBDA_DIR, relPath), "utf8");
}

// Paths that start a run and store both snapshots on the execution row.
const PINNED = ["execution-resolver.ts", "app-invoke-handler.ts"];

// Known gap, split out of CIT-840 by decision D26 and tracked as CIT-842:
// eval-runner.ts dispatchExecutionCase starts runs with no snapshot and no
// PUBLISHED or organisation check. Listed so the meta-test stays exact; when
// CIT-842 pins it, move it to PINNED.
//
// Decision D32 (option A) closed CIT-842 as no attacker path: the only caller
// of this dispatch is startEvalRun, which admits an agentTargetId only when it
// is an agent-configs row of the suite's organisation (or the all-organisations
// sentinel). eval-run-agent-target-gate-pin.test.ts pins that gate and the
// single caller, so this entry stays until the dispatch itself is pinned.
const KNOWN_UNPINNED = ["eval-runner.ts"];

describe("execution start snapshot coverage guard (CIT-840)", () => {
  test.each(PINNED)(
    "%s stores both workflow snapshots on the execution row",
    (file) => {
      const source = readSource(file);
      expect(source).toMatch(
        /workflowDefinitionSnapshot:\s*workflow\.definition/,
      );
      expect(source).toMatch(
        /workflowConfigurationSnapshot:\s*workflow\.configuration\s*\|\|\s*["']\{\}["']/,
      );
    },
  );

  test("meta-test: every file that emits execution.start.requested is registered", () => {
    const emitters = lambdaSources().filter((f) =>
      readSource(f).includes("execution.start.requested"),
    );
    expect(new Set(emitters)).toEqual(new Set([...PINNED, ...KNOWN_UNPINNED]));
  });

  test("a file listed as known unpinned does not store the snapshots yet", () => {
    for (const file of KNOWN_UNPINNED) {
      expect(readSource(file)).not.toMatch(/workflowDefinitionSnapshot/);
    }
  });
});
