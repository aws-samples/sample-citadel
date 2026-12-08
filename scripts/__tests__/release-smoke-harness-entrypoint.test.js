/**
 * Guard test (CIT-736): the release-path smoke harness entrypoint loads and
 * runs under the repo's TypeScript.
 *
 * `npx ts-node run-smoke.ts` crashed in ts-node 10.9.2 with TypeScript 7.0.2
 * (`TypeError: Cannot read properties of undefined (reading 'fileExists')` at
 * ts-node/dist/configuration.js:91) before a line of the harness ran, so the
 * harness could not be started at all. The harness now compiles with its own
 * `tsc` and runs `node` on the output (`npm run smoke`); ts-node is gone.
 *
 * What this suite does:
 *  - runs `npm run smoke` in scripts/smoke/release-path with every variable
 *    the harness requires removed from the environment, and expects the
 *    harness's own missing-configuration error and exit code 1. That covers
 *    the compile step and the load of every module the entrypoint imports.
 *  - checks that package.json, README.md and RUNBOOK.md no longer name ts-node.
 *
 * No network and no AWS: with the variables absent, `cognitoAuth()` throws in
 * `assertEnvComplete()` before any SDK client is built, and the child process
 * gets no AWS credentials, profile or proxy from this process either.
 *
 * Needs the harness's own dependencies (`npm ci` in scripts/smoke/release-path,
 * a separate package with its own lockfile); the Scripts job in ci.yml does
 * that before it runs jest. The build output goes to the gitignored dist/.
 *
 * Plain Node `fs`/`path`/`child_process`, no transform or new dependency, like
 * the other guard tests in this directory.
 */

"use strict";

const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");

const REPO_ROOT = path.resolve(__dirname, "..", "..");
const HARNESS_DIR = path.join(REPO_ROOT, "scripts", "smoke", "release-path");

/** The variables the harness requires (env.ts REQUIRED_ENV), read from the source so a new one is covered. */
function requiredEnvNames() {
  const src = fs.readFileSync(path.join(HARNESS_DIR, "env.ts"), "utf8");
  const block = /REQUIRED_ENV\s*=\s*\[([\s\S]*?)\]\s*as const/.exec(src);
  if (!block) throw new Error("REQUIRED_ENV not found in env.ts");
  return [...block[1].matchAll(/"([A-Z0-9_]+)"/g)].map((m) => m[1]);
}

/**
 * A clean child environment: only what `npm run` needs to start (PATH, HOME,
 * TMPDIR), never the caller's AWS_* variables, profile or proxy settings.
 */
function cleanEnv() {
  const env = {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    // Keep the harness off the instance metadata endpoint whatever happens.
    AWS_EC2_METADATA_DISABLED: "true",
  };
  if (process.env.TMPDIR) env.TMPDIR = process.env.TMPDIR;
  return env;
}

describe("release-path smoke harness entrypoint (CIT-736)", () => {
  const read = (...p) => fs.readFileSync(path.join(HARNESS_DIR, ...p), "utf8");

  test("the harness's own dependencies are installed (run `npm ci` in scripts/smoke/release-path)", () => {
    const tsc = path.join(HARNESS_DIR, "node_modules", ".bin", "tsc");
    expect(fs.existsSync(tsc)).toBe(true);
  });

  test("requiredEnvNames reads the list from env.ts", () => {
    const names = requiredEnvNames();
    expect(names).toContain("GRAPHQL_API_URL");
    expect(names).toContain("SMOKE_FIXTURE_PASSWORD");
    expect(names.length).toBeGreaterThanOrEqual(9);
  });

  test("`npm run smoke` without configuration exits 1 with the harness's missing-variable error", () => {
    const result = spawnSync("npm", ["run", "smoke"], {
      cwd: HARNESS_DIR,
      env: cleanEnv(),
      encoding: "utf8",
      timeout: 120000,
    });
    const output = `${result.stdout ?? ""}${result.stderr ?? ""}`;

    expect(result.error).toBeUndefined();
    expect(result.status).toBe(1);
    expect(output).toContain("[run-smoke] FAILED:");
    expect(output).toContain("Missing required environment variable(s):");
    // Every required variable is named, so a variable dropped from the
    // message (or from the entrypoint's check) is caught.
    for (const name of requiredEnvNames()) {
      expect(output).toContain(name);
    }
    // The runner crash this guard exists for, and other load failures.
    expect(output).not.toMatch(/fileExists/);
    expect(output).not.toMatch(/TypeError/);
    expect(output).not.toMatch(
      /ERR_REQUIRE_ESM|ERR_UNKNOWN_FILE_EXTENSION|Cannot find module/,
    );
    expect(output).not.toMatch(/error TS\d+/);
  }, 130000);

  test("`npm run typecheck` still passes in the harness", () => {
    const result = spawnSync("npm", ["run", "typecheck"], {
      cwd: HARNESS_DIR,
      env: cleanEnv(),
      encoding: "utf8",
      timeout: 120000,
    });
    expect(`${result.stdout ?? ""}${result.stderr ?? ""}`).not.toMatch(
      /error TS\d+/,
    );
    expect(result.status).toBe(0);
  }, 130000);

  test("package.json does not run or depend on ts-node", () => {
    const pkg = JSON.parse(read("package.json"));
    for (const [name, cmd] of Object.entries(pkg.scripts)) {
      expect({ name, cmd }).not.toEqual({
        name,
        cmd: expect.stringMatching(/ts-node/),
      });
    }
    expect(pkg.devDependencies).not.toHaveProperty("ts-node");
    expect(pkg.dependencies ?? {}).not.toHaveProperty("ts-node");
  });

  test("README.md and RUNBOOK.md no longer tell the operator to run ts-node", () => {
    for (const file of ["README.md", "RUNBOOK.md"]) {
      expect({ file, text: read(file) }).not.toEqual({
        file,
        text: expect.stringMatching(/ts-node/),
      });
    }
  });

  test("RUNBOOK.md runs the harness through `npm run smoke`", () => {
    expect(read("RUNBOOK.md")).toMatch(/^npm run smoke\b/m);
  });
});
