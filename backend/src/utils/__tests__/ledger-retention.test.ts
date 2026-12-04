/**
 * ledger-retention.test.ts — CIT-569.
 *
 * Governance ledger rows and approval grants used to expire after 90 days, and
 * each of six TypeScript writers (plus two Python ones) hard-coded the figure.
 * The audit trail a regulated tenant needs vanished after one quarter. The
 * figure now lives in `LEDGER_RETENTION_DAYS` (365), mirrored by
 * arbiter/governance/retention.py, and every writer reads it.
 *
 * These tests pin: the value; the TypeScript/Python mirror; and that no writer
 * declares its own `TTL_DAYS`. The scheduled export that keeps rows beyond even
 * this window is covered by arbiter/ledgerExport and the arbiter-stack test.
 */
import * as fs from "fs";
import * as path from "path";
import { LEDGER_RETENTION_DAYS } from "../ledger-retention";
import { retentionDaysForScope } from "../governance-ledger-writer";

const SRC = path.resolve(__dirname, "..", "..");
const REPO = path.resolve(SRC, "..", "..");

/** Every TypeScript module that stamps a `ttl` on a ledger row. */
const WRITERS = [
  "utils/governance-ledger-writer.ts",
  "lambda/eval-drift-finding-writer.ts",
  "lambda/utils/release-gate-finding-writer.ts",
  "lambda/utils/release-promotion-approval-writer.ts",
  "lambda/utils/auto-rollback-finding-writer.ts",
  "lambda/utils/tool-approval-grant-writer.ts",
];

function read(rel: string): string {
  return fs.readFileSync(path.join(SRC, rel), "utf8");
}

describe("LEDGER_RETENTION_DAYS", () => {
  test("is 365 days", () => {
    expect(LEDGER_RETENTION_DAYS).toBe(365);
  });

  test("matches arbiter/governance/retention.py", () => {
    const py = fs.readFileSync(
      path.join(REPO, "arbiter", "governance", "retention.py"),
      "utf8",
    );
    const match = py.match(/^LEDGER_RETENTION_DAYS\s*=\s*(\d+)\s*$/m);
    expect(match).not.toBeNull();
    expect(Number(match![1])).toBe(LEDGER_RETENTION_DAYS);
  });
});

describe("every ledger writer uses the shared figure", () => {
  test.each(WRITERS)(
    "%s imports it and declares no TTL_DAYS of its own",
    (rel) => {
      const source = read(rel);
      expect(source).toMatch(/ledger-retention/);
      expect(source).not.toMatch(/\bTTL_DAYS\s*=\s*\d/);
    },
  );

  test("no other module that writes to the ledger table hard-codes a TTL_DAYS", () => {
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.name === "__tests__" || entry.name === "node_modules")
          continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".d.ts")) {
          const text = fs.readFileSync(full, "utf8");
          if (
            text.includes("GOVERNANCE_LEDGER_TABLE") &&
            /\bTTL_DAYS\s*=\s*\d/.test(text)
          ) {
            offenders.push(path.relative(SRC, full));
          }
        }
      }
    };
    walk(SRC);
    expect(offenders).toEqual([]);
  });
});

describe("retentionDaysForScope", () => {
  test.each([
    "registry-approval",
    "app-publish-approval",
    "workflow-publish-approval",
    "workflow-unpublish",
    "intake-privileged-mutation",
    "org-enforcement-mode",
    "app-delete",
    "user-role-assignment",
  ] as const)("%s is kept for the shared retention", (scope) => {
    expect(retentionDaysForScope(scope)).toBe(LEDGER_RETENTION_DAYS);
  });

  test("a scope override can only extend the shared figure, never shorten it", () => {
    // The override table's entries are all <= the shared figure today, so the
    // result is the shared figure; the rule is pinned for the day one is not.
    for (const scope of ["app-delete", "agent-delete", "approval-policy-put"]) {
      expect(retentionDaysForScope(scope)).toBeGreaterThanOrEqual(
        LEDGER_RETENTION_DAYS,
      );
    }
  });
});
