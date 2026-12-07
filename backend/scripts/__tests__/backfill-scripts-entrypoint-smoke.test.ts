/**
 * Entrypoint smoke tests for the backfill scripts (finding: runnability
 * defect — backfill-org-name-reservations.ts and backfill-org-ids.ts were
 * unit-tested via exported functions but never actually EXECUTED as a CLI,
 * so three runnability defects (tsconfig typeRoots, ESM/CJS entry-guard
 * mismatch, missing npm wiring) shipped undetected).
 *
 * Unlike the other test files in this directory, these tests do NOT import
 * the scripts' exported functions. They spawn each script as a REAL
 * subprocess — via `npm run <script>`, the exact invocation an operator
 * uses, and via `node scripts/<file>.ts`, Node's native TypeScript
 * execution path — and assert on real process exit codes and real stdout/
 * stderr. This is the only way to catch defects that only manifest at the
 * module-loading/entry-guard level, which exported-function unit tests
 * structurally cannot see.
 *
 * No AWS calls are made: every case here is reached before any AWS SDK
 * client is constructed, because the scripts fail their env-var
 * preconditions first.
 */
import { spawnSync } from "child_process";
import * as path from "path";

const BACKEND_ROOT = path.resolve(__dirname, "..", "..");

/** Env with every var the two scripts require stripped out, so each run
 * deterministically hits its "env var required" fail-fast path regardless
 * of the ambient shell environment the test runner happens to inherit. */
function strippedEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  delete env.ORGANIZATIONS_TABLE;
  delete env.ORGANISATION_TABLE;
  delete env.REGISTRY_ID;
  delete env.USER_POOL_ID;
  delete env.AGENT_CONFIG_TABLE;
  delete env.TOOL_CONFIG_TABLE;
  delete env.USER_ORG_MEMBERSHIP_TABLE;
  return env;
}

describe("backfill-user-org-membership.ts entrypoint", () => {
  it("via `npm run backfill:user-org-membership` exits non-zero with a clean env-var error, no crash", () => {
    const result = spawnSync("npm", ["run", "backfill:user-org-membership"], {
      cwd: BACKEND_ROOT,
      env: strippedEnv(),
      encoding: "utf8",
      timeout: 20000,
    });

    expect(result.status).not.toBe(0);
    expect(result.status).not.toBeNull();
    const output = `${result.stdout ?? ""}${result.stderr ?? ""}`;
    expect(output).toContain("USER_POOL_ID env var required");
    expect(output).not.toContain("Cannot find name");
    expect(output).not.toContain("ERR_REQUIRE_ESM");
  });

  it("via `node scripts/backfill-user-org-membership.ts` (native TS execution) exits non-zero with the same clean error", () => {
    const result = spawnSync(
      process.execPath,
      ["scripts/backfill-user-org-membership.ts"],
      {
        cwd: BACKEND_ROOT,
        env: strippedEnv(),
        encoding: "utf8",
        timeout: 20000,
      },
    );

    expect(result.status).not.toBe(0);
    expect(result.status).not.toBeNull();
    const output = `${result.stdout ?? ""}${result.stderr ?? ""}`;
    expect(output).toContain("USER_POOL_ID env var required");
    expect(output).not.toContain("ReferenceError: require is not defined");
    expect(output).not.toContain("Cannot find name");
  });

  it("--dry-run / --apply arg parsing does not crash before the env-var check", () => {
    const result = spawnSync(
      "npm",
      ["run", "backfill:user-org-membership", "--", "--dry-run"],
      {
        cwd: BACKEND_ROOT,
        env: strippedEnv(),
        encoding: "utf8",
        timeout: 20000,
      },
    );

    expect(result.status).not.toBe(0);
    const output = `${result.stdout ?? ""}${result.stderr ?? ""}`;
    expect(output).toContain("USER_POOL_ID env var required");
  });
});

describe("backfill-membership-roles.ts entrypoint", () => {
  it("via `npm run backfill:membership-roles` exits non-zero with a clean env-var error, no crash", () => {
    const result = spawnSync("npm", ["run", "backfill:membership-roles"], {
      cwd: BACKEND_ROOT,
      env: strippedEnv(),
      encoding: "utf8",
      timeout: 20000,
    });

    expect(result.status).not.toBe(0);
    expect(result.status).not.toBeNull();
    const output = `${result.stdout ?? ""}${result.stderr ?? ""}`;
    expect(output).toContain("USER_POOL_ID env var required");
    expect(output).not.toContain("Cannot find name");
    expect(output).not.toContain("ERR_REQUIRE_ESM");
  });

  it("via `node scripts/backfill-membership-roles.ts` (native TS execution) exits non-zero with the same clean error", () => {
    const result = spawnSync(
      process.execPath,
      ["scripts/backfill-membership-roles.ts"],
      {
        cwd: BACKEND_ROOT,
        env: strippedEnv(),
        encoding: "utf8",
        timeout: 20000,
      },
    );

    expect(result.status).not.toBe(0);
    expect(result.status).not.toBeNull();
    const output = `${result.stdout ?? ""}${result.stderr ?? ""}`;
    expect(output).toContain("USER_POOL_ID env var required");
    expect(output).not.toContain("ReferenceError: require is not defined");
    expect(output).not.toContain("Cannot find name");
  });
});

describe("backfill-org-name-reservations.ts entrypoint", () => {
  it("via `npm run backfill:org-name-reservations` exits non-zero with a clean env-var error, no crash", () => {
    const result = spawnSync("npm", ["run", "backfill:org-name-reservations"], {
      cwd: BACKEND_ROOT,
      env: strippedEnv(),
      encoding: "utf8",
      timeout: 20000,
    });

    expect(result.status).not.toBe(0);
    expect(result.status).not.toBeNull();
    const output = `${result.stdout ?? ""}${result.stderr ?? ""}`;
    expect(output).toContain("ORGANIZATIONS_TABLE env var required");
    // Must be the clean thrown-Error message, not a stack-trace crash from
    // a module-loading failure (e.g. TS2580 / ERR_REQUIRE_ESM).
    expect(output).not.toContain("Cannot find name");
    expect(output).not.toContain("ERR_REQUIRE_ESM");
  });

  it("via `node scripts/backfill-org-name-reservations.ts` (native TS execution) exits non-zero with the same clean error", () => {
    const result = spawnSync(
      process.execPath,
      ["scripts/backfill-org-name-reservations.ts"],
      {
        cwd: BACKEND_ROOT,
        env: strippedEnv(),
        encoding: "utf8",
        timeout: 20000,
      },
    );

    expect(result.status).not.toBe(0);
    expect(result.status).not.toBeNull();
    const output = `${result.stdout ?? ""}${result.stderr ?? ""}`;
    expect(output).toContain("ORGANIZATIONS_TABLE env var required");
    expect(output).not.toContain("ReferenceError: require is not defined");
    expect(output).not.toContain("Cannot find name");
  });

  it("--dry-run wiring does not crash before the env-var check (arg parsing is safe)", () => {
    const result = spawnSync(
      "npm",
      ["run", "backfill:org-name-reservations", "--", "--dry-run"],
      {
        cwd: BACKEND_ROOT,
        env: strippedEnv(),
        encoding: "utf8",
        timeout: 20000,
      },
    );

    expect(result.status).not.toBe(0);
    const output = `${result.stdout ?? ""}${result.stderr ?? ""}`;
    expect(output).toContain("ORGANIZATIONS_TABLE env var required");
  });
});

describe("backfill-org-ids.ts entrypoint", () => {
  it("via `npm run backfill:org-ids` exits non-zero with a clean env-var error, no crash", () => {
    const result = spawnSync("npm", ["run", "backfill:org-ids"], {
      cwd: BACKEND_ROOT,
      env: strippedEnv(),
      encoding: "utf8",
      timeout: 20000,
    });

    expect(result.status).not.toBe(0);
    expect(result.status).not.toBeNull();
    const output = `${result.stdout ?? ""}${result.stderr ?? ""}`;
    expect(output).toContain("REGISTRY_ID env var required");
    expect(output).not.toContain("Cannot find name");
    expect(output).not.toContain("ERR_REQUIRE_ESM");
  });

  it("via `ts-node scripts/backfill-org-ids.ts` exits non-zero with a clean env-var error", () => {
    // backfill-org-ids.ts imports a local project module
    // (../src/services/registry-service) without a file extension, which
    // Node's native ESM loader for .ts files cannot resolve (ESM requires
    // explicit extensions for relative specifiers). That import-resolution
    // gap is a separate, pre-existing defect from the three this task
    // fixes (tsconfig typeRoots / entry-guard / npm wiring) and is reported
    // in the task summary rather than patched here, since fixing it for
    // native ESM breaks resolution under ts-node and ts-jest (which resolve
    // against the .ts source, not a compiled .js sibling) — a three-way
    // conflict needing its own decision. This script is therefore verified
    // via ts-node, the invocation its own header comment documents and the
    // one the npm script uses.
    const result = spawnSync(
      "npx",
      ["ts-node", "scripts/backfill-org-ids.ts"],
      {
        cwd: BACKEND_ROOT,
        env: strippedEnv(),
        encoding: "utf8",
        timeout: 20000,
      },
    );

    expect(result.status).not.toBe(0);
    expect(result.status).not.toBeNull();
    const output = `${result.stdout ?? ""}${result.stderr ?? ""}`;
    expect(output).toContain("REGISTRY_ID env var required");
    expect(output).not.toContain("Cannot find name");
  });

  it("--dry-run wiring does not crash before the env-var check (arg parsing is safe)", () => {
    const result = spawnSync(
      "npm",
      ["run", "backfill:org-ids", "--", "--dry-run"],
      {
        cwd: BACKEND_ROOT,
        env: strippedEnv(),
        encoding: "utf8",
        timeout: 20000,
      },
    );

    expect(result.status).not.toBe(0);
    const output = `${result.stdout ?? ""}${result.stderr ?? ""}`;
    expect(output).toContain("REGISTRY_ID env var required");
  });
});

describe("backfill-app-stage-vars.ts entrypoint", () => {
  /** APPS_TABLE stripped, AWS_REGION supplied so the script reaches its
   * own env-var check instead of failing earlier on region resolution. */
  function envWithRegionOnly(): NodeJS.ProcessEnv {
    const env = strippedEnv();
    delete env.APPS_TABLE;
    env.AWS_REGION = "us-west-2";
    return env;
  }

  it("via `npx ts-node scripts/backfill-app-stage-vars.ts` (CommonJS execution) exits non-zero with a clean env-var error — verifies the dual-mode entry guard's CJS branch (require.main === module)", () => {
    const result = spawnSync(
      "npx",
      ["ts-node", "scripts/backfill-app-stage-vars.ts"],
      {
        cwd: BACKEND_ROOT,
        env: envWithRegionOnly(),
        encoding: "utf8",
        timeout: 20000,
      },
    );

    expect(result.status).not.toBe(0);
    expect(result.status).not.toBeNull();
    const output = `${result.stdout ?? ""}${result.stderr ?? ""}`;
    expect(output).toContain("APPS_TABLE env var required");
    expect(output).not.toContain("Cannot find name");
    expect(output).not.toContain("ERR_REQUIRE_ESM");
  });

  it("--dry-run arg parsing does not crash before the env-var check (ts-node/CJS execution)", () => {
    const result = spawnSync(
      "npx",
      ["ts-node", "scripts/backfill-app-stage-vars.ts", "--dry-run"],
      {
        cwd: BACKEND_ROOT,
        env: envWithRegionOnly(),
        encoding: "utf8",
        timeout: 20000,
      },
    );

    expect(result.status).not.toBe(0);
    const output = `${result.stdout ?? ""}${result.stderr ?? ""}`;
    expect(output).toContain("APPS_TABLE env var required");
  });

  it("via native `node scripts/backfill-app-stage-vars.ts` (ESM execution): module loading fails on the SAME pre-existing, unrelated defect documented for backfill-org-ids.ts — Node's native ESM loader cannot resolve the extensionless relative import `./lib/resolve-region` (ESM requires explicit file extensions for relative specifiers). This failure happens at import-resolution time, BEFORE the entry guard's own code ever runs, so this case cannot verify the guard fix itself (that is covered by the ts-node/CJS cases above, where the guard's `require.main === module` branch is what actually executes). Kept here only to pin down and document the known-open gap so a future fix to the import doesn't silently regress without a failing test to catch it.", () => {
    const result = spawnSync(
      process.execPath,
      ["scripts/backfill-app-stage-vars.ts"],
      {
        cwd: BACKEND_ROOT,
        env: envWithRegionOnly(),
        encoding: "utf8",
        timeout: 20000,
      },
    );

    expect(result.status).not.toBe(0);
    const output = `${result.stdout ?? ""}${result.stderr ?? ""}`;
    expect(output).toContain("ERR_MODULE_NOT_FOUND");
    expect(output).not.toContain("Cannot find name");
  });
});

describe("audit-cognito-custom-attributes.ts entrypoint", () => {
  it("via `npm run audit:cognito-custom-attributes` exits non-zero with a clean env-var error, no crash", () => {
    const result = spawnSync(
      "npm",
      ["run", "audit:cognito-custom-attributes"],
      {
        cwd: BACKEND_ROOT,
        env: strippedEnv(),
        encoding: "utf8",
        timeout: 20000,
      },
    );

    expect(result.status).not.toBe(0);
    expect(result.status).not.toBeNull();
    const output = `${result.stdout ?? ""}${result.stderr ?? ""}`;
    expect(output).toContain("USER_POOL_ID env var required");
    expect(output).not.toContain("Cannot find name");
    expect(output).not.toContain("ERR_REQUIRE_ESM");
  });

  it("via `node scripts/audit-cognito-custom-attributes.ts` (native TS execution) exits non-zero with the same clean error", () => {
    const result = spawnSync(
      process.execPath,
      ["scripts/audit-cognito-custom-attributes.ts"],
      {
        cwd: BACKEND_ROOT,
        env: strippedEnv(),
        encoding: "utf8",
        timeout: 20000,
      },
    );

    expect(result.status).not.toBe(0);
    expect(result.status).not.toBeNull();
    const output = `${result.stdout ?? ""}${result.stderr ?? ""}`;
    expect(output).toContain("USER_POOL_ID env var required");
    expect(output).not.toContain("ReferenceError: require is not defined");
    expect(output).not.toContain("Cannot find name");
  });

  it("--apply / --json arg parsing does not crash before the env-var check", () => {
    const result = spawnSync(
      "npm",
      ["run", "audit:cognito-custom-attributes", "--", "--apply", "--json"],
      {
        cwd: BACKEND_ROOT,
        env: strippedEnv(),
        encoding: "utf8",
        timeout: 20000,
      },
    );

    expect(result.status).not.toBe(0);
    const output = `${result.stdout ?? ""}${result.stderr ?? ""}`;
    expect(output).toContain("USER_POOL_ID env var required");
  });

  it("--dry-run / --out arg parsing does not crash before the env-var check", () => {
    const result = spawnSync(
      "npm",
      [
        "run",
        "audit:cognito-custom-attributes",
        "--",
        "--dry-run",
        "--out",
        "/dev/null",
      ],
      {
        cwd: BACKEND_ROOT,
        env: strippedEnv(),
        encoding: "utf8",
        timeout: 20000,
      },
    );

    expect(result.status).not.toBe(0);
    const output = `${result.stdout ?? ""}${result.stderr ?? ""}`;
    expect(output).toContain("USER_POOL_ID env var required");
  });
});

describe("backfill-worker-state-ttl.ts entrypoint", () => {
  it("via `npm run backfill:worker-state-ttl` refuses without --environment, before any AWS client exists", () => {
    const result = spawnSync("npm", ["run", "backfill:worker-state-ttl"], {
      cwd: BACKEND_ROOT,
      env: strippedEnv(),
      encoding: "utf8",
      timeout: 20000,
    });

    expect(result.status).not.toBe(0);
    expect(result.status).not.toBeNull();
    const output = `${result.stdout ?? ""}${result.stderr ?? ""}`;
    expect(output).toContain("--environment is required");
    expect(output).not.toContain("Cannot find name");
    expect(output).not.toContain("ERR_REQUIRE_ESM");
  });

  it("via `node scripts/backfill-worker-state-ttl.ts` (native TS execution) exits non-zero with the same clean error", () => {
    const result = spawnSync(
      process.execPath,
      ["scripts/backfill-worker-state-ttl.ts"],
      {
        cwd: BACKEND_ROOT,
        env: strippedEnv(),
        encoding: "utf8",
        timeout: 20000,
      },
    );

    expect(result.status).not.toBe(0);
    expect(result.status).not.toBeNull();
    const output = `${result.stdout ?? ""}${result.stderr ?? ""}`;
    expect(output).toContain("--environment is required");
    expect(output).not.toContain("ReferenceError: require is not defined");
    expect(output).not.toContain("Cannot find name");
  });

  it("--apply arg parsing does not crash before the environment check", () => {
    const result = spawnSync(
      "npm",
      ["run", "backfill:worker-state-ttl", "--", "--apply"],
      {
        cwd: BACKEND_ROOT,
        env: strippedEnv(),
        encoding: "utf8",
        timeout: 20000,
      },
    );

    expect(result.status).not.toBe(0);
    const output = `${result.stdout ?? ""}${result.stderr ?? ""}`;
    expect(output).toContain("--environment is required");
  });
});
