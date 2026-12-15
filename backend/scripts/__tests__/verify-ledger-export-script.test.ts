/**
 * Runs verify-ledger-export.mjs itself with stubbed AWS clients (CIT-727).
 * The stub (fixtures/ledger-export-stub.mjs) replaces `send` on every client
 * the script uses, so no test makes an AWS call. The three cases of the row:
 * the minimum-window case, a real failure, the normal pass.
 */

import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const SCRIPT = path.join(__dirname, "../verify-ledger-export.mjs");
const STUB = path.join(__dirname, "fixtures/ledger-export-stub.mjs");
const MIN_WINDOW_S = 15 * 60;

type Check = { name: string; status: string; detail: string };
type Pending = { type: string; toTimeAgeS: number } | null;
type StubState = { watermarkAgeS: number; pending: Pending };

function run(
  states: [StubState, StubState],
  extra: { exportStatus?: string; args?: string[] } = {},
) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ledger-stub-"));
  const calls = path.join(dir, "calls.txt");
  fs.writeFileSync(calls, "");
  try {
    const res = spawnSync(
      process.execPath,
      [
        "--import",
        STUB,
        SCRIPT,
        "--environment",
        "dev",
        "--region",
        "us-west-2",
        ...(extra.args ?? []),
      ],
      {
        encoding: "utf8",
        timeout: 60_000,
        env: {
          PATH: process.env.PATH ?? "",
          AWS_EC2_METADATA_DISABLED: "true",
          LEDGER_STUB_SCENARIO: JSON.stringify({
            before: states[0],
            after: states[1],
            exportStatus: extra.exportStatus,
          }),
          LEDGER_STUB_CALLS: calls,
        },
      },
    );
    const report = res.stdout ? JSON.parse(res.stdout) : null;
    const called = fs.readFileSync(calls, "utf8").split("\n").filter(Boolean);
    return { code: res.status, stderr: res.stderr, report, called };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const check = (report: { checks: Check[] }, name: string) =>
  report.checks.find((c) => c.name === name);

// Before the invocation an INCREMENTAL export is pending and finishes at the
// invocation: the new watermark is that export's toTime.
const pendingBefore = (toTimeAgeS: number): StubState => ({
  watermarkAgeS: 6 * 3600,
  pending: { type: "INCREMENTAL_EXPORT", toTimeAgeS },
});

describe("verify-ledger-export.mjs with stubbed clients", () => {
  jest.setTimeout(90_000);

  it("reports nothing new to export, and exits 0, when the invoke finishes the pending export inside the window", () => {
    const { code, report, called } = run([
      pendingBefore(5 * 60),
      { watermarkAgeS: 5 * 60, pending: null },
    ]);
    expect(code).toBe(0);
    expect(report.passed).toBe(true);
    const state = check(report, "state");
    expect(state?.status).toBe("pass");
    expect(state?.detail).toContain("nothing new to export");
    expect(state?.detail).toContain(`${MIN_WINDOW_S}s`);
    // It verified no export: no wait, no object check.
    expect(called).not.toContain("DescribeExportCommand");
    expect(called).not.toContain("ListObjectsV2Command");
  });

  it("fails, exit 1, when the window has passed and the exporter started no export", () => {
    const { code, report } = run([
      pendingBefore(MIN_WINDOW_S + 60),
      { watermarkAgeS: MIN_WINDOW_S + 60, pending: null },
    ]);
    expect(code).toBe(1);
    expect(report.passed).toBe(false);
    const state = check(report, "state");
    expect(state?.status).toBe("fail");
    expect(state?.detail).toContain("no pending export");
    expect(JSON.stringify(report)).not.toContain("nothing new to export");
  });

  it("fails, exit 1, when the pending export failed and the watermark did not move", () => {
    const { code, report } = run([
      pendingBefore(5 * 60),
      { watermarkAgeS: 6 * 3600, pending: null },
    ]);
    expect(code).toBe(1);
    expect(check(report, "state")?.status).toBe("fail");
    expect(JSON.stringify(report)).not.toContain("nothing new to export");
  });

  it("fails, exit 1, when nothing was pending before and the invoke started nothing", () => {
    const idle: StubState = { watermarkAgeS: 5 * 60, pending: null };
    const { code, report } = run([idle, idle]);
    expect(code).toBe(1);
    expect(check(report, "state")?.status).toBe("fail");
  });

  it("passes every check, exit 0, when the exporter started an export", () => {
    const { code, report, called } = run([
      { watermarkAgeS: 6 * 3600, pending: null },
      {
        watermarkAgeS: 6 * 3600,
        pending: { type: "INCREMENTAL_EXPORT", toTimeAgeS: 0 },
      },
    ]);
    expect(code).toBe(0);
    expect(report.passed).toBe(true);
    expect(report.checks.every((c: Check) => c.status === "pass")).toBe(true);
    expect(report.checks.map((c: Check) => c.name)).toEqual(
      expect.arrayContaining([
        "state",
        "export-completed",
        "objects",
        "kms-decrypt",
        "object-retention",
      ]),
    );
    expect(JSON.stringify(report)).not.toContain("nothing new to export");
    expect(called).toContain("DescribeExportCommand");
  });

  it("still fails, exit 1, when the started export FAILED", () => {
    const { code, report } = run(
      [
        { watermarkAgeS: 6 * 3600, pending: null },
        {
          watermarkAgeS: 6 * 3600,
          pending: { type: "INCREMENTAL_EXPORT", toTimeAgeS: 0 },
        },
      ],
      { exportStatus: "FAILED" },
    );
    expect(code).toBe(1);
    expect(check(report, "export-completed")?.status).toBe("fail");
  });
});
