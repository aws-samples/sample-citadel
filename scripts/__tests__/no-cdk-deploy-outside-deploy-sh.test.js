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
 *   - deploy.yml must keep CI as a gate and must not offer a skip switch;
 *   - `--no-verify` (skips the post-deploy smoke) may appear in a workflow only
 *     as `if [ "$NO_VERIFY" = "true" ]; then overrides+=(--no-verify); fi`, fed
 *     by a boolean `no_verify` dispatch input that defaults to false, never as a
 *     bare flag on a ./deploy.sh line; buildspec-deploy.yml may not carry it.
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

/** Every comment-free line that carries `--no-verify`. */
function findNoVerifyLines(text) {
  return stripComments(text)
    .split("\n")
    .filter((line) => /--no-verify\b/.test(line));
}

/**
 * The one shape a workflow may use to pass --no-verify: appended to the
 * `overrides` array under an `if` on the NO_VERIFY variable.
 */
const GATED_NO_VERIFY =
  /^\s*if \[ "\$NO_VERIFY" = "true" \]; then overrides\+=\(--no-verify\); fi\s*$/;

/** `--no-verify` lines that are not the gated overrides form. */
function findUngatedNoVerify(text) {
  return findNoVerifyLines(text).filter((line) => !GATED_NO_VERIFY.test(line));
}

/** `./deploy.sh` commands (continuations joined) that carry `--no-verify`. */
function findBareDeployShNoVerify(text) {
  const lines = stripComments(text).split("\n");
  const violations = [];
  lines.forEach((line, i) => {
    if (!/(^|[\s"'`(])\.\/deploy\.sh(\s|$)/.test(line)) return;
    let command = line;
    let j = i;
    while (/\\\s*$/.test(lines[j]) && j + 1 < lines.length) {
      j += 1;
      command += ` ${lines[j]}`;
    }
    if (/--no-verify\b/.test(command)) violations.push(line);
  });
  return violations;
}

/** The block of one workflow_dispatch input, or null. */
function inputBlock(text, input) {
  const block = stripComments(text).match(
    new RegExp(`${input}:\\n(?:\\s+.*\\n)+?(?=\\s{6}\\w|\\n\\S)`),
  );
  return block ? block[0] : null;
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

    test("catches a bare --no-verify on a ./deploy.sh line", () => {
      const bare = 'run: ./deploy.sh --expect-ref "$SHA" --all --no-verify';
      expect(findUngatedNoVerify(bare)).toHaveLength(1);
      expect(findBareDeployShNoVerify(bare)).toHaveLength(1);
    });

    test("catches --no-verify on a continuation line of ./deploy.sh", () => {
      const continued =
        'run: |\n  ./deploy.sh --expect-ref "$SHA" \\\n    --all --no-verify';
      expect(findBareDeployShNoVerify(continued)).toHaveLength(1);
    });

    test("catches --no-verify appended to overrides without the NO_VERIFY test", () => {
      expect(
        findUngatedNoVerify("run: |\n  overrides+=(--no-verify)"),
      ).toHaveLength(1);
      expect(
        findUngatedNoVerify(
          '  if [ "$OTHER" = "true" ]; then overrides+=(--no-verify); fi',
        ),
      ).toHaveLength(1);
    });

    test("accepts the gated overrides form and ignores comments", () => {
      expect(
        findUngatedNoVerify(
          '  if [ "$NO_VERIFY" = "true" ]; then overrides+=(--no-verify); fi',
        ),
      ).toEqual([]);
      expect(findUngatedNoVerify("# pass --no-verify to skip")).toEqual([]);
      expect(
        findBareDeployShNoVerify(
          './deploy.sh --expect-ref "$SHA" --all "${overrides[@]}"',
        ),
      ).toEqual([]);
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

  test.each([
    [
      "deploy.yml",
      deploy,
      ["allow_deletions", "allow_replacements", "no_verify"],
    ],
    ["rollback.yml", rollback, ["allow_deletions", "allow_replacements"]],
  ])(
    "%s overrides default to false and are booleans",
    (_name, text, inputs) => {
      for (const input of inputs) {
        const block = inputBlock(text, input);
        expect(block).not.toBeNull();
        expect(block).toMatch(/default:\s*false/);
        expect(block).toMatch(/type:\s*boolean/);
      }
    },
  );

  test("deploy.yml builds its overrides array like rollback.yml and keeps --expect-ref", () => {
    const body = stripComments(deploy);
    expect(body).toMatch(/overrides=\(\)/);
    expect(body).toMatch(
      /\.\/deploy\.sh --expect-ref "\$GITHUB_SHA" --all "\$\{overrides\[@\]\}"/,
    );
    expect(body).toMatch(
      /if \[ "\$ALLOW_DELETIONS" = "true" \]; then overrides\+=\(--allow-deletions\); fi/,
    );
    expect(body).toMatch(
      /if \[ "\$ALLOW_REPLACEMENTS" = "true" \]; then overrides\+=\(--allow-replacements\); fi/,
    );
  });

  test("deploy.yml feeds every override from its own dispatch input", () => {
    const body = stripComments(deploy);
    expect(body).toMatch(
      /ALLOW_DELETIONS:\s*\$\{\{\s*inputs\.allow_deletions\s*\}\}/,
    );
    expect(body).toMatch(
      /ALLOW_REPLACEMENTS:\s*\$\{\{\s*inputs\.allow_replacements\s*\}\}/,
    );
    expect(body).toMatch(/NO_VERIFY:\s*\$\{\{\s*inputs\.no_verify\s*\}\}/);
  });

  test("deploy.yml uploads the mode parameter snapshot with the manifest", () => {
    expect(stripComments(deploy)).toMatch(/deployment-mode-parameters\.json/);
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

  // --no-verify skips the smoke. A workflow may pass it only through the gated
  // overrides line, fed by a boolean input that defaults to false; a bare flag
  // on a ./deploy.sh line would skip the smoke on every run.
  test.each([
    ["deploy.yml", deploy],
    ["rollback.yml", rollback],
  ])(
    "%s passes --no-verify only through the gated overrides line",
    (_name, text) => {
      expect(findUngatedNoVerify(text)).toEqual([]);
      expect(findBareDeployShNoVerify(text)).toEqual([]);
    },
  );

  test("deploy.yml's gated --no-verify line is tied to a boolean no_verify input that defaults to false", () => {
    expect(findNoVerifyLines(deploy)).toHaveLength(1);
    const block = inputBlock(deploy, "no_verify");
    expect(block).not.toBeNull();
    expect(block).toMatch(/type:\s*boolean/);
    expect(block).toMatch(/default:\s*false/);
    expect(stripComments(deploy)).toMatch(
      /NO_VERIFY:\s*\$\{\{\s*inputs\.no_verify\s*\}\}/,
    );
  });

  test("rollback.yml does not pass --no-verify at all", () => {
    expect(findNoVerifyLines(rollback)).toEqual([]);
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
