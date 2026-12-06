/**
 * Guard test (CIT-559): the repo-level script suites run in CI.
 *
 * scripts/test-deploy-sh.sh pins the deploy.sh gates (expected ref, tree state,
 * deletion and replacement gates, the pepper, the smoke, the mode-parameter
 * warnings), and the suites under scripts/__tests__ pin toolchain parity, the
 * live-identifier scan and the rule that deploys go through deploy.sh. None of
 * them ran in any CI job, so a regression in a gate merged green.
 *
 * This test fails when .github/workflows/ci.yml
 *
 *   - has no job that runs `bash scripts/test-deploy-sh.sh`, the root jest
 *     suites (`npx jest`) and the Python audit tests together;
 *   - gives that job a job-level `if:` or `continue-on-error`, so it could be
 *     skipped or ignored (a required check that can be skipped proves nothing);
 *   - leaves a suite under scripts/__tests__ that no CI step names or that the
 *     root jest config does not collect, unless it is listed in NOT_YET_IN_CI
 *     with the reason.
 *
 * Making the job a required status check is a branch-protection setting that
 * lives outside the repository; the job's name is the check to require.
 *
 * Plain Node `fs`/`path` + regex, no transform or new dependency, like the
 * other guard tests in this directory.
 */

"use strict";

const fs = require("fs");
const path = require("path");

const REPO_ROOT = path.resolve(__dirname, "..", "..");
const SUITES_DIR = path.join("scripts", "__tests__");

/**
 * Suites that exist but do not run in CI yet, each with the reason. Empty: every
 * suite runs in the job. Remove an entry when its suite joins the job.
 */
const NOT_YET_IN_CI = {};

function read(relPath) {
  return fs.readFileSync(path.join(REPO_ROOT, relPath), "utf8");
}

function stripComments(text) {
  return text
    .split("\n")
    .filter((line) => !/^\s*#/.test(line))
    .join("\n");
}

/** Top-level jobs of a workflow: { name -> the job's text }. */
function jobs(workflowText) {
  const text = stripComments(workflowText);
  const start = text.search(/^jobs:\s*$/m);
  if (start === -1) throw new Error("workflow has no jobs: block");
  const body = text.slice(start).split("\n").slice(1);
  const out = {};
  let current = null;
  for (const line of body) {
    const header = /^ {2}([A-Za-z0-9_-]+):\s*$/.exec(line);
    if (header) {
      current = header[1];
      out[current] = [];
    } else if (current) {
      out[current].push(line);
    }
  }
  return Object.fromEntries(
    Object.entries(out).map(([name, lines]) => [name, lines.join("\n")]),
  );
}

/** The job that runs the repo script suites, or undefined. */
function scriptsJob(workflowText) {
  return Object.entries(jobs(workflowText)).find(([, text]) =>
    /bash scripts\/test-deploy-sh\.sh/.test(text),
  );
}

/** Job-level keys (4-space indent) that would let the job be skipped or ignored. */
function skipSwitches(jobText) {
  return jobText
    .split("\n")
    .filter((line) => /^ {4}(if|continue-on-error):/.test(line));
}

/** Suites under scripts/__tests__ that the job neither names nor collects through jest. */
function uncoveredSuites(files, jobText, jestTestMatch) {
  const jestCollects = (f) =>
    jestTestMatch.some((pattern) => pattern.test(f)) &&
    /\bnpx jest\b/.test(jobText);
  return files.filter((f) => {
    if (!/\.(test\.js|test\.sh)$|^test_.*\.py$/.test(f)) return false;
    if (jestCollects(f)) return false;
    return !jobText.includes(f);
  });
}

describe("ci.yml runs the repo script suites (CIT-559)", () => {
  const ci = read(".github/workflows/ci.yml");
  const found = scriptsJob(ci);
  const [jobName, jobText] = found ?? [undefined, ""];

  test("a job runs scripts/test-deploy-sh.sh", () => {
    expect(found).toBeDefined();
  });

  test("the job also runs scripts/test-deploy-sh-bash32.sh (deploy.sh under bash 3.2, CIT-636)", () => {
    expect(found).toBeDefined();
    expect(jobText).toMatch(/bash scripts\/test-deploy-sh-bash32\.sh/);
  });

  test("the bash 3.2 suite is a file that exists", () => {
    expect(
      fs.existsSync(path.join(REPO_ROOT, "scripts", "test-deploy-sh-bash32.sh")),
    ).toBe(true);
    expect(
      fs.existsSync(
        path.join(REPO_ROOT, "scripts", "lib", "deploy-sh-bash32-inner.sh"),
      ),
    ).toBe(true);
  });

  test("the job also runs the root jest suites", () => {
    expect(jobText).toMatch(/\bnpx jest\b/);
  });

  test("the job also runs the Python audit tests", () => {
    expect(jobText).toMatch(/test_audit_missing_required_permissions\.py/);
  });

  test("the job installs the workspaces first, so jest resolves", () => {
    expect(jobText).toMatch(/run:\s*npm ci\b/);
  });

  test("the job cannot be skipped or ignored", () => {
    expect(found).toBeDefined();
    expect(skipSwitches(jobText)).toEqual([]);
  });

  test("no step of the job is marked continue-on-error", () => {
    expect(found).toBeDefined();
    expect(jobText).not.toMatch(/continue-on-error/);
  });

  test("the job is not behind another job that can be skipped", () => {
    expect(found).toBeDefined();
    const needs = /^ {4}needs:\s*(.+)$/m.exec(jobText);
    expect(needs).toBeNull();
  });

  test("every suite under scripts/__tests__ runs in the job or is listed with a reason", () => {
    const files = fs.readdirSync(path.join(REPO_ROOT, SUITES_DIR));
    const jestConfig = read("jest.config.js");
    expect(jestConfig).toMatch(/roots:\s*\['<rootDir>\/scripts\/__tests__'\]/);
    expect(jestConfig).toMatch(/testMatch:\s*\['\*\*\/\*\.test\.js'\]/);
    const uncovered = uncoveredSuites(files, jobText, [/\.test\.js$/]).filter(
      (f) => !(f in NOT_YET_IN_CI),
    );
    expect(uncovered).toEqual([]);
  });

  test("a NOT_YET_IN_CI entry names a suite that still exists", () => {
    const files = fs.readdirSync(path.join(REPO_ROOT, SUITES_DIR));
    for (const f of Object.keys(NOT_YET_IN_CI)) {
      expect(files).toContain(f);
    }
  });

  test("the job has a stable name to require as a status check", () => {
    expect(jobName).toBeDefined();
    expect(jobText).toMatch(/^ {4}name:\s*\S+/m);
  });
});

describe("bite-proof: the checks flag a missing or weakened job", () => {
  const MINIMAL = [
    "jobs:",
    "  scripts:",
    "    name: Scripts",
    "    runs-on: ubuntu-latest",
    "    steps:",
    "      - run: bash scripts/test-deploy-sh.sh",
    "      - run: npx jest --ci",
  ].join("\n");

  test("a workflow without the deploy.sh test step has no scripts job", () => {
    const wf = MINIMAL.replace("bash scripts/test-deploy-sh.sh", "true");
    expect(scriptsJob(wf)).toBeUndefined();
  });

  test("a job that drops the bash 3.2 step does not name the bash 3.2 suite", () => {
    const withStep = MINIMAL + "\n      - run: bash scripts/test-deploy-sh-bash32.sh";
    const [, withText] = scriptsJob(withStep);
    const [, withoutText] = scriptsJob(MINIMAL);
    expect(withText).toMatch(/bash scripts\/test-deploy-sh-bash32\.sh/);
    expect(withoutText).not.toMatch(/bash scripts\/test-deploy-sh-bash32\.sh/);
  });

  test("a job-level if: or continue-on-error: is flagged", () => {
    const [, text] = scriptsJob(
      MINIMAL.replace(
        "    runs-on: ubuntu-latest",
        "    runs-on: ubuntu-latest\n    if: github.event_name == 'push'",
      ),
    );
    expect(skipSwitches(text)).toHaveLength(1);
    const [, ignored] = scriptsJob(
      MINIMAL.replace(
        "    runs-on: ubuntu-latest",
        "    runs-on: ubuntu-latest\n    continue-on-error: true",
      ),
    );
    expect(skipSwitches(ignored)).toHaveLength(1);
  });

  test("a step-level if: is not a job-level skip switch", () => {
    const [, text] = scriptsJob(
      MINIMAL.replace(
        "      - run: npx jest --ci",
        "      - if: always()\n        run: npx jest --ci",
      ),
    );
    expect(skipSwitches(text)).toEqual([]);
  });

  test("a jest suite is covered only when the job runs jest", () => {
    const withJest = MINIMAL;
    const withoutJest = MINIMAL.replace("npx jest --ci", "true");
    const files = ["a.test.js"];
    expect(uncoveredSuites(files, withJest, [/\.test\.js$/])).toEqual([]);
    expect(uncoveredSuites(files, withoutJest, [/\.test\.js$/])).toEqual([
      "a.test.js",
    ]);
  });

  test("a Python or shell suite is covered only when the job names it", () => {
    const named = MINIMAL + "\n      - run: pytest scripts/__tests__/test_x.py";
    expect(uncoveredSuites(["test_x.py"], named, [/\.test\.js$/])).toEqual([]);
    expect(uncoveredSuites(["test_x.py"], MINIMAL, [/\.test\.js$/])).toEqual([
      "test_x.py",
    ]);
    expect(uncoveredSuites(["y.test.sh"], MINIMAL, [/\.test\.js$/])).toEqual([
      "y.test.sh",
    ]);
  });

  test("comments about the script do not count as running it", () => {
    const commented = MINIMAL.replace(
      "      - run: bash scripts/test-deploy-sh.sh",
      "      # run: bash scripts/test-deploy-sh.sh\n      - run: true",
    );
    expect(scriptsJob(commented)).toBeUndefined();
  });
});
