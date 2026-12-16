/**
 * CIT-842 (decision D32, option A): pin the C14 agent-target gate.
 *
 * Eval EXECUTION cases are dispatched by eval-runner.ts with
 * `run.agentTargetId` as the workflow id, with no workflows-table read, no
 * PUBLISHED check and no snapshots (listed as KNOWN_UNPINNED in
 * execution-start-snapshot-coverage.test.ts). No caller can reach that
 * dispatch with a workflow id today because startEvalRun admits an
 * agentTargetId only when it is a row of the agent-configs table whose orgId
 * is the suite's org or the all-organisations sentinel. These tests fail if
 * that gate is removed, widened to another table (also through a helper that
 * reads WORKFLOWS_TABLE), or moved after a write, or if a second file imports
 * the eval-runner module (a plain, aliased or namespace call all need that
 * import). A second caller that reaches the dispatch without importing the
 * module, for example through a Lambda invoke or an event, is not covered.
 */
import { readFileSync, readdirSync } from "fs";
import { join } from "path";
import {
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  QueryCommand,
} from "@aws-sdk/lib-dynamodb";
import { mockClient } from "aws-sdk-client-mock";
import type { AuthContext, EvalSuite } from "../../types";

process.env.EVAL_SUITES_TABLE = "citadel-eval-suites-test";
process.env.EVAL_RUNS_TABLE = "citadel-eval-runs-test";
process.env.EVAL_RUN_CASE_RESULTS_TABLE = "citadel-eval-run-case-results-test";
process.env.EVAL_CASES_TABLE = "citadel-eval-cases-test";
process.env.EVENT_BUS_NAME = "citadel-agents-test";
process.env.AGENT_CONFIGS_TABLE = "citadel-agents-test";
// The repo's own name for the workflows table. A helper module that reads it
// resolves to the decoy below, so a workflows read can be seen.
process.env.WORKFLOWS_TABLE = "citadel-workflows-test";

jest.mock("../eval-runner", () => ({
  fanOutEvalRun: jest.fn().mockResolvedValue(undefined),
}));
jest.mock("../../utils/notifier-base", () => ({
  emitGovernanceEvent: jest.fn().mockResolvedValue(undefined),
}));

const ddbMock = mockClient(DynamoDBDocumentClient);

import { startEvalRun } from "../eval-run-resolver";
import { fanOutEvalRun } from "../eval-runner";

const SUITES = "citadel-eval-suites-test";
const AGENTS = "citadel-agents-test";
const WORKFLOWS = "citadel-workflows-test"; // = process.env.WORKFLOWS_TABLE
const TARGET = "wf-or-agent-id-1";

const auth: AuthContext = {
  userId: "user-architect",
  username: "architect",
  groups: [],
  roles: ["architect"],
};

const suite: EvalSuite = {
  suiteId: "suite-1",
  orgId: "org-A",
  agentTargetId: "agent-1",
  name: "Suite One",
  description: "",
  semver: "1.0.0",
  status: "FROZEN",
  version: 2,
  references: [],
  createdAt: "2026-01-01T00:00:00.000Z",
  createdBy: "architect-1",
  updatedAt: "2026-01-01T00:00:00.000Z",
};

const input = {
  suiteId: "suite-1",
  agentTargetId: TARGET,
  agentTargetVersion: "v1",
  idempotencyKey: "key-1",
};

// `agentRow` is the agent-configs row for TARGET; a PUBLISHED workflow with
// the same id always exists in the decoy workflows table.
function setup(agentRow: Record<string, unknown> | undefined) {
  ddbMock.on(GetCommand).callsFake((cmd) => {
    if (cmd.TableName === SUITES) return { Item: suite };
    if (cmd.TableName === AGENTS) return { Item: agentRow };
    if (cmd.TableName === WORKFLOWS) {
      return {
        Item: { workflowId: TARGET, orgId: "org-A", status: "PUBLISHED" },
      };
    }
    return { Item: undefined };
  });
  ddbMock.on(QueryCommand).resolves({ Items: [] });
  ddbMock.on(PutCommand).resolves({});
}

function getTables(): string[] {
  return ddbMock
    .commandCalls(GetCommand)
    .map((c) => c.args[0].input.TableName!);
}

beforeEach(() => {
  ddbMock.reset();
  jest.mocked(fanOutEvalRun).mockClear();
});

describe("C14 gate refuses before any write or dispatch (CIT-842)", () => {
  test.each([
    [
      "no agent-configs row, although a PUBLISHED workflow has this id",
      undefined,
    ],
    ["agent-configs row of another organisation", { orgId: "org-B" }],
    ["agent-configs row without orgId", { agentId: TARGET }],
    ["agent-configs row with empty orgId", { orgId: "" }],
  ])("%s", async (_name, agentRow) => {
    setup(agentRow);

    await expect(startEvalRun(input, auth)).rejects.toThrow(
      "ValidationError: agentTargetId not found",
    );

    expect(ddbMock.commandCalls(PutCommand)).toHaveLength(0);
    expect(ddbMock.commandCalls(QueryCommand)).toHaveLength(0);
    expect(fanOutEvalRun).not.toHaveBeenCalled();
  });
});

describe("C14 gate reads only the agent-configs table (CIT-842)", () => {
  test("an admitted target is checked against agent-configs, never against workflows", async () => {
    setup({ agentId: TARGET, orgId: "org-A" });

    await startEvalRun(input, auth);

    expect(new Set(getTables())).toEqual(new Set([SUITES, AGENTS]));
    const agentGet = ddbMock
      .commandCalls(GetCommand)
      .find((c) => c.args[0].input.TableName === AGENTS)!;
    expect(agentGet.args[0].input.Key).toEqual({ agentId: TARGET });
  });

  test("a refused target is also checked against agent-configs only", async () => {
    setup(undefined);

    await startEvalRun(input, auth).catch(() => undefined);

    expect(new Set(getTables())).toEqual(new Set([SUITES, AGENTS]));
  });

  test("the agent-configs read happens before the first write", async () => {
    setup({ agentId: TARGET, orgId: "org-A" });

    await startEvalRun(input, auth);

    const order = ddbMock.calls().map((c) => c.args[0].constructor.name);
    const agentGetAt = ddbMock
      .calls()
      .findIndex(
        (c) =>
          c.args[0] instanceof GetCommand &&
          c.args[0].input.TableName === AGENTS,
      );
    const firstPutAt = order.indexOf("PutCommand");
    expect(agentGetAt).toBeGreaterThanOrEqual(0);
    expect(firstPutAt).toBeGreaterThan(agentGetAt);
  });

  test("an admitted target is passed to the fan-out unchanged (the only dispatch path)", async () => {
    setup({ agentId: TARGET, orgId: "org-A" });

    await startEvalRun(input, auth);

    expect(fanOutEvalRun).toHaveBeenCalledTimes(1);
    expect(jest.mocked(fanOutEvalRun).mock.calls[0][2]).toBe(TARGET);
  });
});

describe("the gated resolver is the only way to the unpinned dispatch (CIT-842)", () => {
  const SRC_DIR = join(__dirname, "..", "..");
  const BACKEND_DIR = join(SRC_DIR, "..");

  function files(dir: string, exts: string[]): string[] {
    return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      const p = join(dir, entry.name);
      if (entry.isDirectory()) {
        return entry.name === "__tests__" || entry.name === "node_modules"
          ? []
          : files(p, exts);
      }
      return exts.some((e) => entry.name.endsWith(e)) &&
        !/\.test\.[cm]?[jt]s$/.test(entry.name) &&
        !entry.name.endsWith(".d.ts")
        ? [p]
        : [];
    });
  }

  function callers(symbol: string): string[] {
    const call = new RegExp(`(?<![\\w.])${symbol}\\(`);
    return files(SRC_DIR, [".ts"])
      .filter((f) =>
        readFileSync(f, "utf8")
          .split("\n")
          .some(
            (l) =>
              call.test(l) &&
              !/^\s*(export\s+)?(async\s+)?function\b/.test(l) &&
              !/^\s*(\*|\/\/)/.test(l),
          ),
      )
      .map((f) => f.slice(SRC_DIR.length + 1));
  }

  // Every non-test source file that names the eval-runner module in an import,
  // a dynamic import or a require, whatever it then calls it.
  function importersOfEvalRunner(): string[] {
    const importsIt =
      /(?:\bfrom|\bimport\s*\(?|\brequire\s*\()\s*["'](?:[^"']*\/)?eval-runner(?:\.[cm]?[jt]s)?["']/;
    return ["src", "lib", "bin", "scripts"]
      .map((d) => join(BACKEND_DIR, d))
      .flatMap((d) => files(d, [".ts", ".js", ".mjs", ".cjs"]))
      .filter((f) => importsIt.test(readFileSync(f, "utf8")))
      .map((f) => f.slice(BACKEND_DIR.length + 1))
      .sort();
  }

  test("fanOutEvalRun is called only by eval-run-resolver.ts", () => {
    expect(callers("fanOutEvalRun")).toEqual(["lambda/eval-run-resolver.ts"]);
  });

  test("dispatchExecutionCase is called only by eval-runner.ts", () => {
    expect(callers("dispatchExecutionCase")).toEqual(["lambda/eval-runner.ts"]);
  });

  test("only eval-run-resolver.ts imports the eval-runner module, under any alias", () => {
    expect(importersOfEvalRunner()).toEqual([
      "src/lambda/eval-run-resolver.ts",
    ]);
  });

  test("eval-run-resolver.ts has no workflows-table access", () => {
    const source = readFileSync(
      join(SRC_DIR, "lambda", "eval-run-resolver.ts"),
      "utf8",
    );
    expect(source).not.toMatch(/WORKFLOWS?_TABLE|workflows?[-_ ]table/i);
  });
});
