/**
 * Guard test: no workflow step runs `npx <package>` for a package that the
 * lockfile of the step's working directory does not pin.
 *
 * `npx <pkg>` with no local copy installs the latest version on the fly.
 * The scheduled Advisory Scan did that for audit-ci (frontend/package.json
 * declared none), got a newer release than the one the repo had been
 * tested with, and failed (CIT-667).
 *
 * Reach, on purpose limited to what a line scan can decide:
 *  - Reads every `run:` step (one-line, one-line quoted, and block form with
 *    or without an indentation indicator) of every file under
 *    .github/workflows, so a new workflow is covered without editing this test.
 *  - A per-file test compares the number of `run:` keys that carry a value with
 *    the number of steps the parser read, so a layout the parser cannot read
 *    (4-space indent, step dashes at the `steps:` indent, ...) fails loudly
 *    instead of passing in silence. Flow-style steps (`- { run: ... }`) are
 *    not counted and so are not caught by that check.
 *  - The working directory is the step's `working-directory`, else the job's
 *    `defaults.run.working-directory`, else the workflow's (above `jobs:`), else
 *    the repo root. A value may be quoted, carry a trailing `# comment`, or be
 *    `${{ github.workspace }}` or `${{ github.workspace }}/<dir>`. Any other
 *    `${{ ... }}` value is a violation ("cannot resolve working-directory") for
 *    a step that calls npx; it never falls back to the root. The package-lock.json
 *    of that directory decides; a directory with no lockfile of its own (a
 *    workspace member such as backend/) uses the nearest ancestor's.
 *  - A package counts as pinned when the lockfile lists it as a top-level
 *    `node_modules/<name>` entry or a top-level entry whose `bin` provides the
 *    command (so `npx tsc` resolves to typescript).
 *  - `npx -p/--package`, `npx pkg@version` and `npx -c/--call` always fail:
 *    they name an install on the command line.
 *  - `pip install` in a run step must name `pkg==version` or `-r <file>` with an
 *    existing file; a bare package name fails (the pip-audit install in the
 *    Advisory Scan was one). The pins inside a `-r` file are checked only for
 *    arbiter/requirements-audit.txt.
 *  - `npx` and `pip install` are found after whitespace, `;`, `&`, `|`, `(`, a
 *    backtick or a quote, so `bash -c "npx pkg"` is read. Quotes around a
 *    token are dropped.
 *  Not covered: buildspec-*.yml, package.json scripts, shell scripts, `npm exec`,
 *  `pnpm dlx`, a command assembled from a variable (`$CMD pkg`), flow-style
 *  steps, and whether `npm ci` ran before the step (the lockfile says what would
 *  be installed, not that it was).
 *
 * Plain Node fs/path, no YAML dependency, like the sibling guard tests.
 */

"use strict";

const fs = require("fs");
const path = require("path");

const REPO_ROOT = path.resolve(__dirname, "..", "..");
const WORKFLOW_DIR = path.join(REPO_ROOT, ".github", "workflows");

const indentOf = (line) => line.match(/^ */)[0].length;

/**
 * One `working-directory` value as written in YAML -> { dir } (repo-relative)
 * or { error }. Drops a trailing ` # comment` and one pair of matching quotes,
 * maps `${{ github.workspace }}` (and `${{ github.workspace }}/<dir>`) to the
 * repo root (and `<dir>`), and refuses any other `${{ ... }}` expression: the
 * guard cannot know what it expands to, so it must not guess the root.
 */
function resolveWorkingDirectory(raw) {
  let v = raw.replace(/\s+#.*$/, "").trim();
  const quoted = v.match(/^(["'])(.*)\1$/);
  if (quoted) v = quoted[2].trim();
  const workspace = v.match(/^\$\{\{\s*github\.workspace\s*\}\}(?:\/(.*))?$/);
  if (workspace) v = (workspace[1] || "").trim();
  if (v.includes("${{")) {
    return { error: `cannot resolve working-directory ${raw.trim()}` };
  }
  return { dir: v === "" ? "." : v };
}

/** Steps of one workflow file: [{ job, name, workingDirectory, dirError, run }]. */
function parseSteps(text) {
  const lines = text.split("\n");
  const jobsAt = lines.findIndex((l) => /^jobs:\s*$/.test(l));
  if (jobsAt === -1) return [];

  // Workflow-level `defaults.run.working-directory` (above `jobs:`).
  const workflowDefault = lines
    .slice(0, jobsAt)
    .join("\n")
    .match(
      /^defaults:[ \t]*\n {2}run:[ \t]*\n(?: {4}[^\n]*\n)*? {4}working-directory:[ \t]*([^\n]*)/m,
    );

  // Split the jobs section into job blocks (two-space keys).
  const jobs = [];
  for (let i = jobsAt + 1; i < lines.length; i++) {
    const m = lines[i].match(/^ {2}([\w-]+):\s*$/);
    if (m) jobs.push({ id: m[1], lines: [] });
    else if (jobs.length) jobs[jobs.length - 1].lines.push(lines[i]);
  }

  const steps = [];
  for (const job of jobs) {
    const stepsAt = job.lines.findIndex((l) => /^ {4}steps:\s*$/.test(l));
    const header = (
      stepsAt === -1 ? job.lines : job.lines.slice(0, stepsAt)
    ).join("\n");
    const defaults = header.match(
      /^ {4}defaults:\s*\n {6}run:\s*\n(?: {8}[^\n]*\n)*? {8}working-directory:[ \t]*([^\n]*)/m,
    );
    const jobDirRaw = defaults
      ? defaults[1]
      : workflowDefault
        ? workflowDefault[1]
        : ".";
    if (stepsAt === -1) continue;

    // Step blocks start at a dash on the steps indent.
    const stepLines = job.lines.slice(stepsAt + 1);
    const blocks = [];
    for (const line of stepLines) {
      if (/^ {6}- /.test(line)) blocks.push([line]);
      else if (blocks.length) blocks[blocks.length - 1].push(line);
    }
    for (const block of blocks) {
      const dirMatch = block
        .join("\n")
        .match(/^ {6}(?:- | {2})working-directory:[ \t]*([^\n]*)/m);
      const runAt = block.findIndex((l) => /^ {6}(?:- | {2})run:/.test(l));
      if (runAt === -1) continue;
      const first = block[runAt].replace(/^ {6}(?:- | {2})run:\s*/, "");
      let run;
      if (/^[|>](?:[1-9][+-]?|[+-][1-9]?)?\s*$/.test(first)) {
        run = [];
        for (const l of block.slice(runAt + 1)) {
          if (l.trim() !== "" && indentOf(l) <= 8) break;
          run.push(l);
        }
        run = run.join("\n");
      } else {
        // One pair of matching quotes around a one-line command is YAML
        // quoting, not part of the command.
        const quoted = first.match(/^(["'])(.*)\1\s*$/);
        run = quoted ? quoted[2] : first;
      }
      const nameMatch = block
        .join("\n")
        .match(/^ {6}(?:- | {2})name:\s*(.+)$/m);
      const resolved = resolveWorkingDirectory(
        dirMatch ? dirMatch[1] : jobDirRaw,
      );
      steps.push({
        job: job.id,
        name: nameMatch ? nameMatch[1].trim() : "(unnamed)",
        workingDirectory: resolved.dir || ".",
        dirError: resolved.error || null,
        run,
      });
    }
  }
  return steps;
}

/** Whitespace tokens with the quotes a shell would remove from their ends. */
function unquoteTokens(text) {
  return text
    .split(/\s+/)
    .map((t) => t.replace(/^["']+|["']+$/g, ""))
    .filter(Boolean);
}

/** Every `npx` call in a run script: [{ pkg, problem }]. */
function findNpxCalls(run) {
  const calls = [];
  const code = run
    .split("\n")
    .filter((l) => !/^\s*#/.test(l))
    .join("\n");
  for (const m of code.matchAll(/(?:^|[\s;&|(`"'])npx\s+([^\n;&|)`]*)/g)) {
    const tokens = unquoteTokens(m[1]);
    let problem = null;
    let pkg = null;
    for (const t of tokens) {
      if (/^(-p|--package|-c|--call)(=|$)/.test(t)) {
        problem = `${t} installs on the command line`;
        break;
      }
      if (t.startsWith("-")) continue;
      pkg = t;
      break;
    }
    if (!problem && pkg && /^(@[^/@]+\/)?[^@]+@./.test(pkg)) {
      problem = `${pkg} names a version on the command line`;
    }
    calls.push({ pkg, problem });
  }
  return calls;
}

/** package-lock.json that governs `dir` (repo-relative), or null. */
function lockfileFor(dir) {
  let current = path.normalize(dir);
  for (;;) {
    const candidate = path.join(REPO_ROOT, current, "package-lock.json");
    if (fs.existsSync(candidate)) return candidate;
    if (current === "." || current === path.sep) return null;
    current = path.dirname(current);
  }
}

/** True when the lockfile pins `pkg` or a package whose bin is `pkg`. */
function lockfilePins(lockfilePath, pkg) {
  const { packages = {} } = JSON.parse(fs.readFileSync(lockfilePath, "utf8"));
  if (packages[`node_modules/${pkg}`]) return true;
  return Object.entries(packages).some(([key, meta]) => {
    if (!key.startsWith("node_modules/")) return false;
    if (key.indexOf("node_modules/", "node_modules/".length) !== -1) {
      return false; // nested copy, not what npx resolves from the root
    }
    const bin = meta.bin;
    if (!bin) return false;
    if (typeof bin === "string")
      return key.slice("node_modules/".length) === pkg;
    return Object.prototype.hasOwnProperty.call(bin, pkg);
  });
}

/** `run:` keys that carry a value, comment lines ignored. */
function countRunKeys(text) {
  const code = text
    .split("\n")
    .filter((l) => !/^\s*#/.test(l))
    .join("\n");
  return (code.match(/^\s*(?:-\s+)?run:[ \t]*\S/gm) || []).length;
}

/** Every `pip install` in a run script: [{ problem }] (problem null = fine). */
function findPipInstalls(run) {
  const code = run
    .split("\n")
    .filter((l) => !/^\s*#/.test(l))
    .join("\n");
  const out = [];
  for (const m of code.matchAll(
    /(?:^|[\s;&|(`"'])pip3?\s+install\s+([^\n;&|)`]*)/g,
  )) {
    const tokens = unquoteTokens(m[1]);
    let problem = null;
    for (let i = 0; i < tokens.length; i++) {
      const t = tokens[i];
      if (t === "-r" || t === "--requirement") {
        const file = tokens[i + 1];
        if (!file || !fs.existsSync(path.join(REPO_ROOT, file))) {
          problem = `-r ${file} names a file that does not exist`;
        }
        i++;
      } else if (t.startsWith("-")) {
        continue;
      } else if (!/==[^=\s]/.test(t)) {
        problem = `${t} is not pinned with ==`;
      }
    }
    out.push({ problem });
  }
  return out;
}

/** Violations for a workflow text: ["job / step: reason"]. */
function pipViolationsFor(text) {
  const out = [];
  for (const step of parseSteps(text)) {
    for (const call of findPipInstalls(step.run)) {
      if (call.problem) {
        out.push(`${step.job} / ${step.name}: ${call.problem}`);
      }
    }
  }
  return out;
}

/** Violations for a workflow text: ["job / step: reason"]. */
function violationsFor(text) {
  const out = [];
  for (const step of parseSteps(text)) {
    const calls = findNpxCalls(step.run);
    if (calls.length && step.dirError) {
      out.push(`${step.job} / ${step.name}: ${step.dirError}`);
      continue;
    }
    for (const call of calls) {
      const where = `${step.job} / ${step.name} (cwd ${step.workingDirectory})`;
      if (call.problem) {
        out.push(`${where}: ${call.problem}`);
      } else if (call.pkg) {
        const lock = lockfileFor(step.workingDirectory);
        if (!lock) {
          out.push(`${where}: no package-lock.json governs this directory`);
        } else if (!lockfilePins(lock, call.pkg)) {
          out.push(
            `${where}: npx ${call.pkg} is not pinned by ${path.relative(REPO_ROOT, lock)}`,
          );
        }
      }
    }
  }
  return out;
}

const workflows = fs
  .readdirSync(WORKFLOW_DIR)
  .filter((f) => /\.ya?ml$/.test(f))
  .sort();

describe("workflow npx calls are pinned by a lockfile", () => {
  test.each(workflows)("%s has no npx call of an unpinned package", (file) => {
    const text = fs.readFileSync(path.join(WORKFLOW_DIR, file), "utf8");
    expect(violationsFor(text)).toEqual([]);
  });

  test.each(workflows)(
    "%s: the parser reads every run: step (no silent skips)",
    (file) => {
      const text = fs.readFileSync(path.join(WORKFLOW_DIR, file), "utf8");
      expect(parseSteps(text)).toHaveLength(countRunKeys(text));
    },
  );

  test.each(workflows)("%s installs Python packages only pinned", (file) => {
    const text = fs.readFileSync(path.join(WORKFLOW_DIR, file), "utf8");
    expect(pipViolationsFor(text)).toEqual([]);
  });

  test("the pip-audit requirements file pins every entry with ==", () => {
    const lines = fs
      .readFileSync(
        path.join(REPO_ROOT, "arbiter", "requirements-audit.txt"),
        "utf8",
      )
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith("#"));
    expect(lines.length).toBeGreaterThan(0);
    expect(lines.filter((l) => !/^[A-Za-z0-9_.-]+==\S+$/.test(l))).toEqual([]);
    expect(lines.some((l) => l.startsWith("pip-audit=="))).toBe(true);
  });

  test("advisory-scan.yml runs every audit-ci with --no-install", () => {
    // Its remediate job runs no `npm ci`, so a plain `npx audit-ci` there can
    // fetch the registry's newest release, which is the CIT-667 failure.
    const text = fs.readFileSync(
      path.join(WORKFLOW_DIR, "advisory-scan.yml"),
      "utf8",
    );
    const lines = parseSteps(text)
      .flatMap((s) => s.run.split("\n"))
      .filter((l) => /\baudit-ci\b/.test(l) && /\bnpx\b/.test(l));
    expect(lines.length).toBeGreaterThanOrEqual(4);
    expect(
      lines.filter((l) => !/\bnpx\s+--no-install\s+audit-ci\b/.test(l)),
    ).toEqual([]);
  });

  test("the scan sees the real npx calls (guard is not vacuous)", () => {
    const all = workflows.flatMap((f) =>
      parseSteps(fs.readFileSync(path.join(WORKFLOW_DIR, f), "utf8")),
    );
    const calls = all.flatMap((s) => findNpxCalls(s.run).map((c) => c.pkg));
    expect(calls).toEqual(expect.arrayContaining(["audit-ci", "tsc", "jest"]));
  });

  describe("detection", () => {
    const wf = (stepBody, jobExtra = "") =>
      [
        "jobs:",
        "  audit:",
        "    runs-on: ubuntu-latest",
        jobExtra,
        "    steps:",
        stepBody,
        "",
      ]
        .filter((l) => l !== "")
        .join("\n");

    test("flags a package no lockfile pins", () => {
      const text = wf(
        "      - name: Audit\n        run: npx definitely-not-pinned-pkg --flag",
      );
      expect(violationsFor(text)).toEqual([
        expect.stringContaining("npx definitely-not-pinned-pkg is not pinned"),
      ]);
    });

    test("accepts a package the root lockfile pins (name and bin)", () => {
      const text = wf(
        "      - name: Audit\n        run: npx --no-install audit-ci --config x\n      - name: Types\n        run: npx tsc --noEmit",
      );
      expect(violationsFor(text)).toEqual([]);
    });

    test("uses the step working-directory lockfile, not the root one", () => {
      // husky is in the root lockfile; the frontend lockfile does not pin it.
      const text = wf(
        "      - name: Hooks\n        run: npx husky\n        working-directory: frontend",
      );
      expect(violationsFor(text)).toEqual([
        expect.stringContaining(
          "npx husky is not pinned by frontend/package-lock.json",
        ),
      ]);
    });

    test("uses the job defaults.run.working-directory", () => {
      const text = wf(
        "      - name: Hooks\n        run: npx husky",
        "    defaults:\n      run:\n        working-directory: frontend",
      );
      expect(violationsFor(text)).toEqual([
        expect.stringContaining("frontend/package-lock.json"),
      ]);
    });

    test("reads a block run script and ignores comment lines", () => {
      const text = wf(
        "      - name: Many\n        run: |\n          # npx commented-out-pkg\n          set -e\n          npx also-not-pinned-pkg\n",
      );
      expect(violationsFor(text)).toEqual([
        expect.stringContaining("npx also-not-pinned-pkg"),
      ]);
    });

    test("flags an install named on the command line", () => {
      for (const cmd of [
        "npx -p some-pkg some-cmd",
        "npx --package=some-pkg some-cmd",
        "npx audit-ci@7.1.1 --config x",
      ]) {
        const text = wf(`      - name: X\n        run: ${cmd}`);
        expect(violationsFor(text)).toHaveLength(1);
      }
    });

    test("reads a quoted one-line run value", () => {
      for (const q of ['"', "'"]) {
        const text = wf(
          `      - name: X\n        run: ${q}npx definitely-not-pinned-pkg${q}`,
        );
        expect(violationsFor(text)).toEqual([
          expect.stringContaining("npx definitely-not-pinned-pkg"),
        ]);
      }
    });

    test("reads a block run script with an indentation indicator", () => {
      for (const ind of ["|2", "|2-", "|-2", ">2+"]) {
        const text = wf(
          `      - name: X\n        run: ${ind}\n          npx definitely-not-pinned-pkg\n`,
        );
        expect(violationsFor(text)).toEqual([
          expect.stringContaining("npx definitely-not-pinned-pkg"),
        ]);
      }
    });

    test("a workflow layout the parser cannot read is counted as unread", () => {
      const fourSpace = [
        "jobs:",
        "    audit:",
        "        runs-on: ubuntu-latest",
        "        steps:",
        "            - name: X",
        "              run: npx definitely-not-pinned-pkg",
        "",
      ].join("\n");
      const dashAtStepsIndent = [
        "jobs:",
        "  audit:",
        "    runs-on: ubuntu-latest",
        "    steps:",
        "    - name: X",
        "      run: npx definitely-not-pinned-pkg",
        "",
      ].join("\n");
      for (const text of [fourSpace, dashAtStepsIndent]) {
        expect(violationsFor(text)).toEqual([]); // the silent pass
        expect(countRunKeys(text)).toBe(1);
        expect(parseSteps(text)).toHaveLength(0); // the per-file test fails on this
      }
    });

    test("counts run keys but not comments or empty values", () => {
      const text =
        "jobs:\n  a:\n    steps:\n      # run: npx x\n      - run: |\n          echo\n";
      expect(countRunKeys(text)).toBe(1);
    });

    test("pip: flags an unpinned package, accepts == and an existing -r file", () => {
      const bad = wf("      - name: P\n        run: pip install pip-audit");
      expect(pipViolationsFor(bad)).toEqual([
        expect.stringContaining("pip-audit is not pinned with =="),
      ]);
      const pinned = wf(
        "      - name: P\n        run: pip install pip-audit==2.10.1",
      );
      expect(pipViolationsFor(pinned)).toEqual([]);
      const req = wf(
        "      - name: P\n        run: pip install -r arbiter/requirements-audit.txt",
      );
      expect(pipViolationsFor(req)).toEqual([]);
      const missing = wf(
        "      - name: P\n        run: pip install -r arbiter/no-such-file.txt",
      );
      expect(pipViolationsFor(missing)).toEqual([
        expect.stringContaining("does not exist"),
      ]);
    });

    describe("working-directory spellings", () => {
      // husky is pinned by the root lockfile only, so a step that really runs
      // in frontend/ must be reported against frontend/package-lock.json.
      const frontendLock =
        "npx husky is not pinned by frontend/package-lock.json";
      const husky = (dirLine, jobExtra) =>
        wf(`      - name: H\n        run: npx husky\n${dirLine}`, jobExtra);

      test.each([
        ['"frontend"', '        working-directory: "frontend"'],
        ["'./frontend'", "        working-directory: './frontend'"],
        ["frontend/", "        working-directory: frontend/"],
        ["a trailing comment", "        working-directory: frontend # the app"],
        [
          "${{ github.workspace }}/frontend",
          "        working-directory: ${{ github.workspace }}/frontend",
        ],
      ])("step value %s resolves to frontend", (_label, dirLine) => {
        expect(violationsFor(husky(dirLine))).toEqual([
          expect.stringContaining(frontendLock),
        ]);
      });

      test("a quoted job default resolves to frontend", () => {
        const text = wf(
          "      - name: H\n        run: npx husky",
          '    defaults:\n      run:\n        working-directory: "frontend"',
        );
        expect(violationsFor(text)).toEqual([
          expect.stringContaining(frontendLock),
        ]);
      });

      test("a workflow-level defaults.run.working-directory is read", () => {
        const text = [
          "defaults:",
          "  run:",
          '    working-directory: "frontend"',
          wf("      - name: H\n        run: npx husky"),
        ].join("\n");
        expect(violationsFor(text)).toEqual([
          expect.stringContaining(frontendLock),
        ]);
      });

      test("a job default overrides the workflow-level default", () => {
        const text = [
          "defaults:",
          "  run:",
          "    working-directory: frontend",
          wf(
            "      - name: H\n        run: npx husky",
            "    defaults:\n      run:\n        working-directory: .",
          ),
        ].join("\n");
        expect(violationsFor(text)).toEqual([]);
      });

      test("${{ github.workspace }} alone maps to the root lockfile", () => {
        const text = husky(
          "        working-directory: ${{ github.workspace }}",
        );
        expect(violationsFor(text)).toEqual([]);
      });

      test("any other expression is a violation, not a fallback to the root", () => {
        const text = husky("        working-directory: ${{ matrix.dir }}");
        expect(violationsFor(text)).toEqual([
          expect.stringContaining("cannot resolve working-directory"),
        ]);
      });

      test("an expression in a job default is a violation too", () => {
        const text = wf(
          "      - name: H\n        run: npx husky",
          "    defaults:\n      run:\n        working-directory: ${{ env.DIR }}",
        );
        expect(violationsFor(text)).toEqual([
          expect.stringContaining("cannot resolve working-directory"),
        ]);
      });
    });

    describe("quoted commands", () => {
      test("flags npx inside bash -c with double or single quotes", () => {
        for (const cmd of [
          'bash -c "npx definitely-not-pinned-pkg"',
          "bash -c 'npx definitely-not-pinned-pkg'",
        ]) {
          const text = wf(
            `      - name: X\n        run: |\n          ${cmd}\n`,
          );
          expect(violationsFor(text)).toEqual([
            expect.stringContaining("npx definitely-not-pinned-pkg"),
          ]);
        }
      });

      test("a quote right before the package name does not hide the call", () => {
        const text = wf(
          '      - name: X\n        run: |\n          sh -c "npx --no-install definitely-not-pinned-pkg"\n',
        );
        expect(violationsFor(text)).toEqual([
          expect.stringContaining("npx definitely-not-pinned-pkg"),
        ]);
      });

      test("pip: flags an unpinned install inside quotes", () => {
        const text = wf(
          '      - name: P\n        run: |\n          bash -c "pip install pip-audit"\n',
        );
        expect(pipViolationsFor(text)).toEqual([
          expect.stringContaining("pip-audit is not pinned with =="),
        ]);
      });
    });

    test("a directory with no own lockfile uses the nearest ancestor", () => {
      // backend/ is a root workspace member with no package-lock.json.
      expect(lockfileFor("backend")).toBe(
        path.join(REPO_ROOT, "package-lock.json"),
      );
    });
  });
});
