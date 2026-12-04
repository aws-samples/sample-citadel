/**
 * Guard test (CIT-560): every deploy pipeline goes through ./deploy.sh.
 *
 * deploy.sh holds the gates a deploy must pass: expected-ref, tree state,
 * stack coverage, the deletion gate, the replacement gate and the API-key
 * pepper. A pipeline that runs `cdk deploy` itself skips all of them. This
 * test fails when one of the pipeline definitions
 *
 *   - .github/workflows/*.yml
 *   - buildspec*.yml
 *
 * runs `cdk deploy` (or passes `--require-approval never`) outside
 * deploy.sh, or when a pipeline that calls deploy.sh drops a gate input:
 *
 *   - ./deploy.sh must be given --expect-ref (otherwise it prompts, and an
 *     unattended run refuses);
 *   - the GitHub deploy and rollback jobs must run on an arm64 runner (the
 *     Lambda and container assets are built for arm64);
 *   - the GitHub environment must come from the dispatch input, never from a
 *     silent `|| 'dev'` fallback that deploys dev-named stacks with
 *     staging or prod credentials;
 *   - deploy.yml must keep CI as a gate and must not offer a skip switch.
 *
 * Intentionally plain Node `fs`/`path` + regex, no transform or new
 * dependency, like the other guard tests in this directory.
 */

"use strict";

const fs = require("fs");
const path = require("path");

const REPO_ROOT = path.resolve(__dirname, "..", "..");

function read(relPath) {
  return fs.readFileSync(path.join(REPO_ROOT, relPath), "utf8");
}

function pipelineFiles() {
  const workflows = fs
    .readdirSync(path.join(REPO_ROOT, ".github", "workflows"))
    .filter((f) => /\.ya?ml$/.test(f))
    .map((f) => path.join(".github", "workflows", f));
  const buildspecs = fs
    .readdirSync(REPO_ROOT)
    .filter((f) => /^buildspec.*\.ya?ml$/.test(f));
  return [...workflows, ...buildspecs];
}

/** Drop whole-line YAML/shell comments so prose about `cdk deploy` is allowed. */
function stripComments(text) {
  return text
    .split("\n")
    .filter((line) => !/^\s*#/.test(line))
    .join("\n");
}

/** Lines that run `cdk deploy` directly (npx, global or via a package script). */
function findCdkDeployViolations(text) {
  return stripComments(text)
    .split("\n")
    .filter((line) => /\bcdk\s+deploy\b/.test(line));
}

function findApprovalBypassViolations(text) {
  return stripComments(text)
    .split("\n")
    .filter((line) => /--require-approval[=\s]+never/.test(line));
}

/** `./deploy.sh` invocations (command lines, not prose) that lack --expect-ref. */
function findDeployShWithoutExpectRef(text) {
  const lines = stripComments(text).split("\n");
  const violations = [];
  lines.forEach((line, i) => {
    if (!/(^|[\s"'`(])\.\/deploy\.sh(\s|$)/.test(line)) return;
    // A command may continue on following lines with a trailing backslash.
    let command = line;
    let j = i;
    while (/\\\s*$/.test(lines[j]) && j + 1 < lines.length) {
      j += 1;
      command += ` ${lines[j]}`;
    }
    if (!/--expect-ref\b/.test(command)) violations.push(line);
  });
  return violations;
}

describe("no cdk deploy outside deploy.sh", () => {
  test("the pipeline scan finds the workflows and buildspecs", () => {
    const files = pipelineFiles();
    expect(files).toEqual(
      expect.arrayContaining([
        ".github/workflows/deploy.yml".split("/").join(path.sep),
        ".github/workflows/rollback.yml".split("/").join(path.sep),
        "buildspec-deploy.yml",
      ]),
    );
  });

  test.each(pipelineFiles())("%s does not run cdk deploy", (file) => {
    expect(findCdkDeployViolations(read(file))).toEqual([]);
  });

  test.each(pipelineFiles())(
    "%s does not pass --require-approval never",
    (file) => {
      expect(findApprovalBypassViolations(read(file))).toEqual([]);
    },
  );

  test.each(pipelineFiles())(
    "%s gives every ./deploy.sh call --expect-ref",
    (file) => {
      expect(findDeployShWithoutExpectRef(read(file))).toEqual([]);
    },
  );

  // --- Bite proof: the scanners must catch what they claim to catch ---
  describe("scanner bite proof", () => {
    test("catches a direct npx cdk deploy", () => {
      expect(
        findCdkDeployViolations("      - run: npx cdk deploy --all"),
      ).toHaveLength(1);
    });

    test("catches cdk deploy continued over lines", () => {
      expect(
        findCdkDeployViolations("run: |\n  npx cdk deploy --all \\\n    --ci"),
      ).toHaveLength(1);
    });

    test("ignores a comment that mentions cdk deploy", () => {
      expect(findCdkDeployViolations("# never run `cdk deploy` here")).toEqual(
        [],
      );
    });

    test("catches --require-approval never in both spellings", () => {
      expect(
        findApprovalBypassViolations("x --require-approval never"),
      ).toHaveLength(1);
      expect(
        findApprovalBypassViolations("x --require-approval=never"),
      ).toHaveLength(1);
    });

    test("catches ./deploy.sh without --expect-ref", () => {
      expect(
        findDeployShWithoutExpectRef("run: ./deploy.sh --all"),
      ).toHaveLength(1);
    });

    test("accepts ./deploy.sh with --expect-ref on a continuation line", () => {
      expect(
        findDeployShWithoutExpectRef(
          'run: |\n  ./deploy.sh \\\n    --expect-ref "$SHA" \\\n    --all',
        ),
      ).toEqual([]);
    });
  });
});

describe("GitHub deploy pipelines", () => {
  const deploy = read(".github/workflows/deploy.yml");
  const rollback = read(".github/workflows/rollback.yml");

  test.each([
    ["deploy.yml", deploy],
    ["rollback.yml", rollback],
  ])("%s calls ./deploy.sh", (_name, text) => {
    expect(stripComments(text)).toMatch(/\.\/deploy\.sh\b/);
  });

  test.each([
    ["deploy.yml", deploy],
    ["rollback.yml", rollback],
  ])("%s deploys from an arm64 runner and never from x86_64", (_name, text) => {
    const runners = [...stripComments(text).matchAll(/runs-on:\s*(\S+)/g)].map(
      (m) => m[1],
    );
    expect(runners.length).toBeGreaterThan(0);
    expect(runners).not.toContain("ubuntu-latest");
    for (const runner of runners) expect(runner).toBe("ubuntu-24.04-arm");
  });

  test.each([
    ["deploy.yml", deploy],
    ["rollback.yml", rollback],
  ])("%s never falls back to the dev environment name", (_name, text) => {
    expect(stripComments(text)).not.toMatch(/vars\.ENVIRONMENT\s*\|\|\s*'dev'/);
  });

  test.each([
    ["deploy.yml", deploy],
    ["rollback.yml", rollback],
  ])(
    "%s refuses a dev ENVIRONMENT under a staging or prod GitHub environment",
    (_name, text) => {
      expect(stripComments(text)).toMatch(/Refuse a dev-named deploy/);
    },
  );

  test("deploy.yml waits for the CI workflow (split gates included)", () => {
    const body = stripComments(deploy);
    expect(body).toMatch(/uses:\s*\.\/\.github\/workflows\/ci\.yml/);
    expect(body).toMatch(/needs:\s*\[?\s*test\s*\]?/);
  });

  test("deploy.yml has no switch that skips the CI gate", () => {
    expect(stripComments(deploy)).not.toMatch(/skip_tests/);
  });

  test("deploy.yml and rollback.yml deploy inside a GitHub environment (approval point)", () => {
    expect(stripComments(deploy)).toMatch(/environment:\s*\$\{\{/);
    expect(stripComments(rollback)).toMatch(/environment:\s*\$\{\{/);
  });

  test("rollback.yml runs the split gates against the ref it redeploys", () => {
    const body = stripComments(rollback);
    expect(body).toMatch(/split:gates/);
    expect(body).toMatch(/ref:\s*\$\{\{\s*inputs\.git_ref\s*\}\}/);
  });

  test("rollback.yml names the redeployed commit, not the dispatching branch tip", () => {
    const body = stripComments(rollback);
    expect(body).not.toMatch(/--expect-ref\s+"?\$GITHUB_SHA/);
    expect(body).not.toMatch(/--expect-ref\s+"?\$\{\{\s*github\.sha/);
  });

  test("rollback.yml deletion and replacement overrides default to false", () => {
    const body = stripComments(rollback);
    for (const input of ["allow_deletions", "allow_replacements"]) {
      const block = body.match(
        new RegExp(`${input}:\\n(?:\\s+.*\\n)+?(?=\\s{6}\\w|\\n\\S)`),
      );
      expect(block).not.toBeNull();
      expect(block[0]).toMatch(/default:\s*false/);
      expect(block[0]).toMatch(/type:\s*boolean/);
    }
  });

  // CIT-561: deploy.sh runs the deployed smoke after the deploy; the
  // pipelines must feed it the fixtures, keep it enabled and keep its report.
  test.each([
    ["deploy.yml", deploy],
    ["rollback.yml", rollback],
  ])("%s passes the smoke fixtures to deploy.sh", (_name, text) => {
    const body = stripComments(text);
    for (const name of [
      "SMOKE_USERNAME",
      "SMOKE_PASSWORD",
      "SMOKE_PROJECT_ID",
      "SMOKE_ECHO_WORKFLOW_ID",
      "SMOKE_TOOL_ID",
    ]) {
      expect(body).toMatch(new RegExp(`${name}:\\s*\\$\\{\\{`));
    }
  });

  test.each([
    ["deploy.yml", deploy],
    ["rollback.yml", rollback],
  ])("%s never passes --no-verify (it would skip the smoke)", (_name, text) => {
    expect(stripComments(text)).not.toMatch(/--no-verify/);
  });

  test.each([
    ["deploy.yml", deploy],
    ["rollback.yml", rollback],
  ])("%s uploads the smoke report even when the run fails", (_name, text) => {
    const body = stripComments(text);
    expect(body).toMatch(/deployment-smoke-report\.json/);
    expect(body).toMatch(
      /- name: Upload deploy log and manifest\n\s+if: always\(\)/,
    );
  });

  test("buildspec-deploy.yml keeps the smoke report as an artifact and never passes --no-verify", () => {
    const spec = stripComments(read("buildspec-deploy.yml"));
    expect(spec).toMatch(/deployment-smoke-report\.json/);
    expect(spec).not.toMatch(/--no-verify/);
  });

  test("deploy.yml pins the same Node and Python versions as ci.yml", () => {
    const ci = read(".github/workflows/ci.yml");
    for (const key of ["NODE_VERSION", "PYTHON_VERSION"]) {
      const pattern = new RegExp(`${key}:\\s*"([^"]+)"`);
      expect(deploy.match(pattern)[1]).toBe(ci.match(pattern)[1]);
    }
  });
});

describe("CodeBuild deploy pipeline", () => {
  const spec = read("buildspec-deploy.yml");

  test("buildspec-deploy.yml calls ./deploy.sh", () => {
    expect(stripComments(spec)).toMatch(/\.\/deploy\.sh\b/);
  });

  test("buildspec-deploy.yml names the resolved source version as the expected ref", () => {
    expect(findDeployShWithoutExpectRef(spec)).toEqual([]);
    expect(stripComments(spec)).toMatch(
      /--expect-ref\s+"?\$\{?CODEBUILD_RESOLVED_SOURCE_VERSION/,
    );
  });
});
