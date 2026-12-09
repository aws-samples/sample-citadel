/**
 * CIT-657 (PR 4 of 6): the platform-admin write confinement reaches the
 * evaluation write callers of assertRowOrg.
 *
 *   eval-resolver      freezeEvalSuite, archiveEvalSuite, cloneEvalSuite,
 *                      markEvalSuiteReferenced, updateEvalSuite and addEvalCase
 *                      (the mutability guard)
 *   eval-run-resolver  startEvalRun
 *
 * For each: an org-a admin on an org-b suite is refused before the first write
 * under strict, proceeds and counts one would-block under shadow, an admin on
 * its own organisation's suite passes, and a non-admin is unchanged.
 */
import {
  DynamoDBDocumentClient,
  DeleteCommand,
  GetCommand,
  PutCommand,
  QueryCommand,
  UpdateCommand,
} from "@aws-sdk/lib-dynamodb";
import {
  EventBridgeClient,
  PutEventsCommand,
} from "@aws-sdk/client-eventbridge";
import { mockClient } from "aws-sdk-client-mock";

process.env.EVAL_SUITES_TABLE = "citadel-eval-suites-test";
process.env.EVAL_CASES_TABLE = "citadel-eval-cases-test";
process.env.EVAL_RUNS_TABLE = "citadel-eval-runs-test";
process.env.EVAL_RUN_CASE_RESULTS_TABLE = "citadel-eval-run-case-results-test";
process.env.EVENT_BUS_NAME = "citadel-agents-test";
process.env.AGENT_CONFIGS_TABLE = "citadel-agents-test";

const ddbMock = mockClient(DynamoDBDocumentClient);
const ebMock = mockClient(EventBridgeClient);

// assertRowOrg stages the platform-admin write confinement by the role-gate
// mode; the mode is stubbed so each test names it.
const mockRoleGateMode = jest.fn();
jest.mock("../../utils/role-gate-mode", () => ({
  ...jest.requireActual("../../utils/role-gate-mode"),
  getRoleGateMode: () => mockRoleGateMode(),
}));

import { handler as evalHandler } from "../eval-resolver";
import { handler as evalRunHandler } from "../eval-run-resolver";
import { __resetGovernanceNotifierForTest } from "../../utils/notifier-base";

type AnyEvent = Record<string, unknown>;

function event(
  fieldName: string,
  args: Record<string, unknown>,
  who: { groups: string[]; org?: string },
): AnyEvent {
  return {
    info: { fieldName },
    arguments: args,
    identity: {
      sub: "u-1",
      username: "u-1",
      "cognito:groups": who.groups,
      ...(who.org ? { "custom:organization": who.org } : {}),
    },
  };
}

const adminA = { groups: ["admin"], org: "org-a" };
const adminB = { groups: ["admin"], org: "org-b" };
const adminNoOrg = { groups: ["admin"] };
const architectA = { groups: ["architect"], org: "org-a" };

const suite = (overrides: Record<string, unknown> = {}) => ({
  suiteId: "suite-1",
  orgId: "org-b",
  agentTargetId: "agent-1",
  name: "Suite",
  description: "",
  semver: "1.0.0",
  status: "DRAFT",
  version: 1,
  references: [],
  createdAt: "2026-01-01T00:00:00.000Z",
  createdBy: "u-1",
  updatedAt: "2026-01-01T00:00:00.000Z",
  ...overrides,
});

const caseInput = {
  name: "Case 1",
  description: "basic",
  kind: "CONVERSATION",
  input: { prompt: "hello" },
  expectedOutcome: { mode: "CONTAINS", target: "hello" },
  requiredTools: [],
  forbiddenTools: [],
};

/** Writes the handlers could reach after the organisation gate. */
function writes(): number {
  return (
    ddbMock.commandCalls(PutCommand).length +
    ddbMock.commandCalls(UpdateCommand).length +
    ddbMock.commandCalls(DeleteCommand).length +
    ebMock.commandCalls(PutEventsCommand).length
  );
}

let logSpy: jest.SpyInstance;

function wouldBlock(): number {
  return logSpy.mock.calls.filter((c) =>
    String(c[0]).includes("PlatformAdminWriteWouldBlock"),
  ).length;
}

beforeEach(() => {
  ddbMock.reset();
  ebMock.reset();
  __resetGovernanceNotifierForTest();
  mockRoleGateMode.mockResolvedValue("strict");
  logSpy = jest.spyOn(console, "log").mockImplementation(() => undefined);
  jest.spyOn(console, "warn").mockImplementation(() => undefined);
  jest.spyOn(console, "error").mockImplementation(() => undefined);
  ebMock.on(PutEventsCommand).resolves({
    FailedEntryCount: 0,
    Entries: [{ EventId: "evt-1" }],
  });
  ddbMock.on(GetCommand).callsFake((i: { TableName?: string }) => {
    if (i.TableName === "citadel-agents-test") {
      return { Item: { agentId: "agent-target-1", orgId: "org-b" } };
    }
    return { Item: suite() };
  });
  ddbMock.on(QueryCommand).resolves({ Items: [] });
  ddbMock.on(PutCommand).resolves({});
  ddbMock.on(DeleteCommand).resolves({});
  ddbMock.on(UpdateCommand).callsFake(() => ({ Attributes: suite() }));
});

afterEach(() => {
  jest.restoreAllMocks();
});

const evalWrites: [string, Record<string, unknown>][] = [
  [
    "updateEvalSuite",
    {
      suiteId: "suite-1",
      input: {
        orgId: "org-b",
        agentTargetId: "agent-1",
        name: "renamed",
        semver: "1.0.0",
      },
    },
  ],
  ["freezeEvalSuite", { suiteId: "suite-1" }],
  ["archiveEvalSuite", { suiteId: "suite-1" }],
  ["cloneEvalSuite", { suiteId: "suite-1", semver: "2.0.0" }],
  ["markEvalSuiteReferenced", { suiteId: "suite-1", referenceId: "ref-1" }],
  ["addEvalCase", { suiteId: "suite-1", input: caseInput }],
];

describe("eval-resolver writes", () => {
  test.each(evalWrites)(
    "%s: strict refuses an org-a admin on an org-b suite before any write",
    async (field, args) => {
      await expect(
        evalHandler(event(field, args, adminA) as never),
      ).rejects.toThrow("Access denied");
      expect(writes()).toBe(0);
    },
  );

  test.each(evalWrites)(
    "%s: strict refuses an admin with no organisation claim before any write",
    async (field, args) => {
      await expect(
        evalHandler(event(field, args, adminNoOrg) as never),
      ).rejects.toThrow("Access denied");
      expect(writes()).toBe(0);
    },
  );

  test.each(evalWrites)(
    "%s: shadow lets an org-a admin through and counts one would-block",
    async (field, args) => {
      mockRoleGateMode.mockResolvedValue("shadow");
      // updateEvalSuite has its own, older rule after the gate: an input
      // orgId must equal the caller's organisation. Past the row gate it
      // refuses a cross-organisation update, so only the gate is asserted.
      const outcome = evalHandler(event(field, args, adminA) as never);
      if (field === "updateEvalSuite") {
        await expect(outcome).rejects.toThrow(/does not match caller/);
      } else {
        await outcome;
        expect(writes()).toBeGreaterThan(0);
      }
      expect(wouldBlock()).toBe(1);
    },
  );

  test.each(evalWrites)(
    "%s: strict passes an admin on its own organisation's suite",
    async (field, args) => {
      await evalHandler(event(field, args, adminB) as never);
      expect(writes()).toBeGreaterThan(0);
      expect(wouldBlock()).toBe(0);
    },
  );

  test("freezeEvalSuite: a non-admin of another organisation is refused whatever the mode", async () => {
    mockRoleGateMode.mockResolvedValue("shadow");
    await expect(
      evalHandler(
        event("freezeEvalSuite", { suiteId: "suite-1" }, architectA) as never,
      ),
    ).rejects.toThrow("Access denied");
    expect(writes()).toBe(0);
  });

  test("getEvalSuite: strict still lets an org-a admin read an org-b suite", async () => {
    await expect(
      evalHandler(
        event("getEvalSuite", { suiteId: "suite-1" }, adminA) as never,
      ),
    ).resolves.toBeDefined();
  });
});

describe("eval-run-resolver startEvalRun", () => {
  const args = {
    input: {
      suiteId: "suite-1",
      agentTargetId: "agent-target-1",
      agentTargetVersion: "v1",
      idempotencyKey: "key-1",
    },
  };

  beforeEach(() => {
    ddbMock.on(GetCommand).callsFake((i: { TableName?: string }) => {
      if (i.TableName === "citadel-agents-test") {
        return { Item: { agentId: "agent-target-1", orgId: "org-b" } };
      }
      return { Item: suite({ status: "FROZEN", version: 2 }) };
    });
  });

  test("strict refuses an org-a admin on an org-b suite before any write", async () => {
    await expect(
      evalRunHandler(event("startEvalRun", args, adminA) as never),
    ).rejects.toThrow("Access denied");
    expect(writes()).toBe(0);
  });

  test("strict refuses an admin with no organisation claim before any write", async () => {
    await expect(
      evalRunHandler(event("startEvalRun", args, adminNoOrg) as never),
    ).rejects.toThrow("Access denied");
    expect(writes()).toBe(0);
  });

  test("shadow lets an org-a admin through and counts one would-block", async () => {
    mockRoleGateMode.mockResolvedValue("shadow");
    await evalRunHandler(event("startEvalRun", args, adminA) as never);
    expect(wouldBlock()).toBe(1);
    expect(ddbMock.commandCalls(PutCommand).length).toBeGreaterThan(0);
  });

  test("strict passes an admin on its own organisation's suite", async () => {
    await evalRunHandler(event("startEvalRun", args, adminB) as never);
    expect(ddbMock.commandCalls(PutCommand).length).toBeGreaterThan(0);
    expect(wouldBlock()).toBe(0);
  });
});
