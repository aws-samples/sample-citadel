/**
 * ledger-retention.test.ts — CIT-569.
 *
 * Governance ledger rows and approval grants used to expire after 90 days, and
 * each of six TypeScript writers (plus two Python ones) hard-coded the figure.
 * The audit trail a regulated tenant needs vanished after one quarter. The
 * figure now lives in `ledgerRetentionDays()` (default 365), mirrored by
 * arbiter/governance/retention.py, and every writer reads it.
 *
 * CIT-649: the figure is a per-environment setting. The stacks set the
 * `LEDGER_RETENTION_DAYS` environment variable on every writer function from a
 * validated synth-time value; a writer that does not receive it uses 365.
 *
 * These tests pin: the default and the bounds; the TypeScript/Python mirror;
 * how the setting is read at runtime; and that no writer declares its own
 * `TTL_DAYS`. The scheduled export that keeps rows beyond even this window is
 * covered by arbiter/ledgerExport and the arbiter-stack test.
 */
import * as fs from "fs";
import * as path from "path";
import {
  DEFAULT_LEDGER_RETENTION_DAYS,
  MAX_LEDGER_RETENTION_DAYS,
  MIN_LEDGER_RETENTION_DAYS,
  ledgerRetentionDays,
  parseLedgerRetentionDays,
} from "../ledger-retention";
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

function pyConstant(name: string): number {
  const py = fs.readFileSync(
    path.join(REPO, "arbiter", "governance", "retention.py"),
    "utf8",
  );
  const match = py.match(new RegExp(`^${name}\\s*=\\s*(\\d+)\\s*$`, "m"));
  expect(match).not.toBeNull();
  return Number(match![1]);
}

describe("ledger retention figures", () => {
  afterEach(() => {
    delete process.env.LEDGER_RETENTION_DAYS;
  });

  test("the default is 365 days", () => {
    expect(DEFAULT_LEDGER_RETENTION_DAYS).toBe(365);
  });

  test("the bounds are 30 and 3650 days", () => {
    expect(MIN_LEDGER_RETENTION_DAYS).toBe(30);
    expect(MAX_LEDGER_RETENTION_DAYS).toBe(3650);
  });

  test.each([
    ["DEFAULT_LEDGER_RETENTION_DAYS", DEFAULT_LEDGER_RETENTION_DAYS],
    ["MIN_LEDGER_RETENTION_DAYS", MIN_LEDGER_RETENTION_DAYS],
    ["MAX_LEDGER_RETENTION_DAYS", MAX_LEDGER_RETENTION_DAYS],
  ])("%s matches arbiter/governance/retention.py", (name, value) => {
    expect(pyConstant(name)).toBe(value);
  });

  test("the Python reader uses the same environment variable name", () => {
    const py = fs.readFileSync(
      path.join(REPO, "arbiter", "governance", "retention.py"),
      "utf8",
    );
    expect(py).toContain(`os.environ.get("LEDGER_RETENTION_DAYS")`);
  });
});

describe("parseLedgerRetentionDays (strict, used at synth)", () => {
  test.each([undefined, ""])("%p means the default", (raw) => {
    expect(parseLedgerRetentionDays(raw)).toBe(365);
  });

  test.each(["30", "365", "730", "3650"])("accepts %s", (raw) => {
    expect(parseLedgerRetentionDays(raw)).toBe(Number(raw));
  });

  test.each([
    "abc",
    "0",
    "-5",
    "29",
    "3651",
    "1.5",
    "365.0",
    "0x10",
    "1e3",
    " 730",
    "730 ",
    "   ",
    "030",
  ])("rejects %p and names the setting and the bounds", (raw) => {
    expect(() => parseLedgerRetentionDays(raw)).toThrow(
      /LEDGER_RETENTION_DAYS.*30.*3650/s,
    );
  });

  test("the message quotes the rejected value", () => {
    expect(() => parseLedgerRetentionDays("29")).toThrow(/'29'/);
  });
});

describe("ledgerRetentionDays (lenient, used by writers)", () => {
  afterEach(() => {
    delete process.env.LEDGER_RETENTION_DAYS;
  });

  test("is 365 when the variable is unset", () => {
    delete process.env.LEDGER_RETENTION_DAYS;
    expect(ledgerRetentionDays()).toBe(365);
  });

  test("reads the variable at call time", () => {
    process.env.LEDGER_RETENTION_DAYS = "730";
    expect(ledgerRetentionDays()).toBe(730);
    process.env.LEDGER_RETENTION_DAYS = "90";
    expect(ledgerRetentionDays()).toBe(90);
  });

  test.each(["", "abc", "0", "29", "3651", "1.5", " 730"])(
    "keeps 365 for the unusable value %p instead of failing the write",
    (raw) => {
      process.env.LEDGER_RETENTION_DAYS = raw;
      expect(ledgerRetentionDays()).toBe(365);
    },
  );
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
  afterEach(() => {
    delete process.env.LEDGER_RETENTION_DAYS;
  });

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
    expect(retentionDaysForScope(scope)).toBe(DEFAULT_LEDGER_RETENTION_DAYS);
  });

  test("a scope override can only extend the shared figure, never shorten it", () => {
    // The override table's entries are all <= the shared figure today, so the
    // result is the shared figure; the rule is pinned for the day one is not.
    for (const scope of ["app-delete", "agent-delete", "approval-policy-put"]) {
      expect(retentionDaysForScope(scope)).toBeGreaterThanOrEqual(
        DEFAULT_LEDGER_RETENTION_DAYS,
      );
    }
  });

  test("a longer setting applies to every scope, the delete scopes included", () => {
    process.env.LEDGER_RETENTION_DAYS = "730";
    for (const scope of [
      "registry-approval",
      "app-delete",
      "agent-delete",
      "approval-policy-put",
      "user-role-assignment",
    ]) {
      expect(retentionDaysForScope(scope)).toBe(730);
    }
  });

  test("a shorter setting shortens an ordinary scope", () => {
    process.env.LEDGER_RETENTION_DAYS = "90";
    expect(retentionDaysForScope("registry-approval")).toBe(90);
  });

  test("a shorter setting never shortens a scope that is overridden to 365", () => {
    process.env.LEDGER_RETENTION_DAYS = "30";
    for (const scope of [
      "app-delete",
      "agent-delete",
      "approval-policy-put",
      "approval-policy-delete",
      "user-role-assignment",
    ]) {
      expect(retentionDaysForScope(scope)).toBe(365);
    }
  });
});
