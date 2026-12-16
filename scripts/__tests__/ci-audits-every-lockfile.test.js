/**
 * Guard test (CIT-843): every tracked package-lock.json is audited by the
 * Security Scan job of .github/workflows/ci.yml.
 *
 * The job audited the root and frontend lockfiles only. The release-path smoke
 * harness has a lockfile of its own (scripts/smoke/release-path) that no step
 * read, so an advisory in its dependencies could not fail CI.
 *
 * For each package-lock.json outside node_modules this test requires:
 *   - an `npx audit-ci` step in the `security` job that audits that
 *     lockfile's directory (the repo root, `working-directory: <dir>`, or
 *     `--directory <dir>`);
 *   - that step to read a config file from that directory (.audit-ci.json), and
 *     the file to exist, to turn on every severity, and to not skip dev
 *     dependencies. Allowlist entries are justified in
 *     audit-ci-allowlist-justifications.md, not here.
 *
 * Plain Node fs/path + regex, like the sibling guard tests in this directory.
 */

"use strict";

const fs = require("fs");
const path = require("path");

const REPO_ROOT = path.resolve(__dirname, "..", "..");
const SKIP_DIRS = new Set(["node_modules", ".git", "cdk.out", "dist", "build"]);

function lockfileDirs(dir = REPO_ROOT, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name) && !entry.name.startsWith(".venv")) {
        lockfileDirs(path.join(dir, entry.name), out);
      }
    } else if (entry.name === "package-lock.json") {
      out.push(path.relative(REPO_ROOT, dir) || ".");
    }
  }
  return out.sort();
}

/** Steps of the `security` job: [{ run, workingDirectory }]. */
function securitySteps(workflowText) {
  const lines = workflowText.split("\n").filter((l) => !/^\s*#/.test(l));
  const start = lines.findIndex((l) => /^ {2}security:\s*$/.test(l));
  if (start === -1) throw new Error("ci.yml has no `security` job");
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    if (/^ {2}\S/.test(lines[i])) {
      end = i;
      break;
    }
  }
  const body = lines.slice(start + 1, end);
  const steps = [];
  let current = null;
  for (const line of body) {
    if (/^ {6}- /.test(line)) {
      current = { text: "" };
      steps.push(current);
    }
    if (current) current.text += `${line}\n`;
  }
  return steps.map((s) => {
    const run = (s.text.match(/^\s*(?:- )?run:\s*(.+)$/m) || [])[1] || "";
    const wd = (s.text.match(/^\s*working-directory:\s*(\S+)\s*$/m) || [])[1];
    return { run: run.trim(), workingDirectory: wd || "." };
  });
}

/** The audit-ci steps that cover `dir`: [{ config }]. */
function auditsOf(steps, dir) {
  const found = [];
  for (const s of steps) {
    if (!/\bnpx\s+(?:--no-install\s+)?audit-ci\b/.test(s.run)) continue;
    const target = (s.run.match(/(?:--directory|-d)[\s=]+(\S+)/) || [])[1];
    const audited = path.posix.normalize(
      target ? path.posix.join(s.workingDirectory, target) : s.workingDirectory,
    );
    if (audited !== dir) continue;
    const config = (s.run.match(/--config[\s=]+(\S+)/) || [])[1];
    found.push({ config, workingDirectory: s.workingDirectory });
  }
  return found;
}

const ci = fs.readFileSync(
  path.join(REPO_ROOT, ".github", "workflows", "ci.yml"),
  "utf8",
);
const steps = securitySteps(ci);
const dirs = lockfileDirs();

describe("Security Scan job audits every lockfile (CIT-843)", () => {
  test("the scan finds the known lockfiles (guard is not vacuous)", () => {
    expect(dirs).toEqual(
      expect.arrayContaining([".", "frontend", "scripts/smoke/release-path"]),
    );
    expect(steps.length).toBeGreaterThan(3);
  });

  test.each(dirs)("%s has an audit-ci step with its own config", (dir) => {
    const audits = auditsOf(steps, dir);
    expect(audits.length).toBeGreaterThan(0);
    const configPath = path.posix.normalize(
      path.posix.join(audits[0].workingDirectory, audits[0].config || ""),
    );
    // The config sits in the audited directory, never a borrowed one.
    expect(path.posix.dirname(configPath)).toBe(dir);
    expect(path.posix.basename(configPath)).toBe(".audit-ci.json");
    const config = JSON.parse(
      fs.readFileSync(path.join(REPO_ROOT, configPath), "utf8"),
    );
    expect(config).toMatchObject({
      low: true,
      moderate: true,
      high: true,
      critical: true,
      "skip-dev": false,
    });
    expect(Array.isArray(config.allowlist)).toBe(true);
  });

  describe("detection", () => {
    const wf = (stepsText) =>
      `jobs:\n  security:\n    runs-on: x\n    steps:\n${stepsText}\n  other:\n    runs-on: x\n`;

    test("reads --directory as the audited directory", () => {
      const s = securitySteps(
        wf(
          "      - name: A\n        run: npx --no-install audit-ci --config sub/.audit-ci.json --directory sub",
        ),
      );
      expect(auditsOf(s, "sub")).toHaveLength(1);
      expect(auditsOf(s, ".")).toHaveLength(0);
    });

    test("reads working-directory as the audited directory", () => {
      const s = securitySteps(
        wf(
          "      - name: A\n        run: npx --no-install audit-ci --config .audit-ci.json\n        working-directory: frontend",
        ),
      );
      expect(auditsOf(s, "frontend")).toHaveLength(1);
    });

    test("ignores an audit-ci step of another job", () => {
      const s = securitySteps(
        `jobs:\n  security:\n    runs-on: x\n    steps:\n      - name: A\n        run: echo hi\n  other:\n    runs-on: x\n    steps:\n      - name: B\n        run: npx --no-install audit-ci --config .audit-ci.json\n`,
      );
      expect(auditsOf(s, ".")).toHaveLength(0);
    });
  });
});
