/**
 * Read-only count of the agents a strict release gate would refuse (CIT-732).
 * Covers the pure classifier, the CLI contract, the DynamoDB requests (the
 * `_canonicalRecordId` projection must go through an attribute-name alias),
 * and that the script imports no write command.
 */
import * as fs from "fs";
import * as path from "path";
import {
  classifyAgents,
  isCutoffUsable,
  loadAgentRowsFromTable,
  parseArgs,
  runCountReleaseGateRefusals,
  type AgentRow,
} from "../count-release-gate-refusals";

const CUTOFF = "2026-06-14T00:00:00.000Z";
const ALL = "All Organizations";

function agent(agentId: string, extra: Partial<AgentRow> = {}): AgentRow {
  return {
    agentId,
    name: `name-${agentId}`,
    orgId: "org-a",
    createdAt: "2026-12-01T00:00:00.000Z",
    ...extra,
  };
}

const none = async (): Promise<boolean> => false;

describe("classifyAgents", () => {
  it("does not count an agent created before the cutoff", async () => {
    const r = await classifyAgents(
      [agent("a1", { createdAt: "2026-01-01T00:00:00.000Z" })],
      CUTOFF,
      none,
    );
    expect(r.atRisk).toBe(0);
    expect(r.findings).toEqual([]);
  });

  it("counts an agent created after the cutoff that has no pointer", async () => {
    const r = await classifyAgents([agent("a1")], CUTOFF, none);
    expect(r.atRisk).toBe(1);
    expect(r.findings).toEqual([
      {
        agentId: "a1",
        name: "name-a1",
        organisation: "org-a",
        createdAt: "2026-12-01T00:00:00.000Z",
        why: "no pointer",
      },
    ]);
  });

  it("counts an agent created exactly at the cutoff (the cutoff is not grandfathered)", async () => {
    const r = await classifyAgents(
      [agent("a1", { createdAt: CUTOFF })],
      CUTOFF,
      none,
    );
    expect(r.findings).toHaveLength(1);
  });

  it.each(["__EMPTY__", "not-a-date", "", "__EFFECTIVE_AT_UNRESOLVED__"])(
    "grandfathers nobody when the cutoff is %p",
    async (badCutoff) => {
      const r = await classifyAgents(
        [agent("a1", { createdAt: "2026-12-01T00:00:00.000Z" })],
        badCutoff,
        none,
      );
      expect(r.atRisk).toBe(1);
      expect(r.findings).toHaveLength(1);
    },
  );

  it("still grandfathers an older agent when the cutoff is a usable ISO timestamp", async () => {
    const r = await classifyAgents(
      [agent("old", { createdAt: "2026-01-01T00:00:00.000Z" })],
      CUTOFF,
      none,
    );
    expect(r.findings).toEqual([]);
  });

  it("counts an agent with no createdAt and says so", async () => {
    const r = await classifyAgents(
      [agent("a1", { createdAt: undefined })],
      CUTOFF,
      none,
    );
    expect(r.noCreatedAt).toBe(1);
    expect(r.findings[0].createdAt).toBe("(missing)");
  });

  it("does not count an agent that has a pointer for its organisation", async () => {
    const lookup = jest.fn().mockResolvedValue(true);
    const r = await classifyAgents([agent("a1")], CUTOFF, lookup);
    expect(r.atRisk).toBe(1);
    expect(r.findings).toEqual([]);
    expect(lookup).toHaveBeenCalledWith("org-a", "a1");
  });

  it("skips a thin name-keyed row (it carries _canonicalRecordId)", async () => {
    const lookup = jest.fn().mockResolvedValue(false);
    const r = await classifyAgents(
      [agent("a1", { _canonicalRecordId: "rec-1" })],
      CUTOFF,
      lookup,
    );
    expect(r.thinSkipped).toBe(1);
    expect(r.rowsScanned).toBe(1);
    expect(r.atRisk).toBe(0);
    expect(lookup).not.toHaveBeenCalled();
  });

  it("looks a seeded platform agent up under the all-organisations scope", async () => {
    const lookup = jest.fn().mockResolvedValue(true);
    const r = await classifyAgents(
      [agent("fab", { orgId: ALL })],
      CUTOFF,
      lookup,
    );
    expect(lookup).toHaveBeenCalledWith(ALL, "fab");
    expect(r.findings).toEqual([]);
  });

  it("counts a seeded platform agent with no all-organisations pointer", async () => {
    const r = await classifyAgents(
      [agent("fab", { orgId: ALL })],
      CUTOFF,
      none,
    );
    expect(r.findings).toHaveLength(1);
    expect(r.findings[0].why).toMatch(/every organisation/);
  });

  it("treats a row with no orgId as having no organisation, without a lookup", async () => {
    const lookup = jest.fn();
    const r = await classifyAgents(
      [agent("a1", { orgId: undefined })],
      CUTOFF,
      lookup,
    );
    expect(lookup).not.toHaveBeenCalled();
    expect(r.findings[0].why).toMatch(/no organisation/);
  });

  it("totals a mixed table", async () => {
    const lookup = jest.fn(async (_org: string, id: string) => id === "has");
    const r = await classifyAgents(
      [
        agent("old", { createdAt: "2026-01-01T00:00:00.000Z" }),
        agent("has"),
        agent("new"),
        agent("nodate", { createdAt: undefined }),
        agent("thin", { _canonicalRecordId: "x" }),
      ],
      CUTOFF,
      lookup,
    );
    expect(r).toMatchObject({
      rowsScanned: 5,
      thinSkipped: 1,
      atRisk: 3,
      noCreatedAt: 1,
    });
    expect(r.findings.map((f) => f.agentId)).toEqual(["new", "nodate"]);
  });
});

describe("isCutoffUsable", () => {
  it.each([CUTOFF, "2026-06-14", "2026-06-14T00:00:00Z"])("accepts %p", (v) =>
    expect(isCutoffUsable(v)).toBe(true),
  );
  it.each([
    "",
    "__EMPTY__",
    "__EFFECTIVE_AT_UNRESOLVED__",
    "not-a-date",
    "2026-13-45",
    undefined,
    5,
  ])("rejects %p", (v) => expect(isCutoffUsable(v)).toBe(false));
});

describe("parseArgs", () => {
  let exitSpy: jest.SpyInstance;
  let errSpy: jest.SpyInstance;
  beforeEach(() => {
    exitSpy = jest.spyOn(process, "exit").mockImplementation(((
      code?: number,
    ) => {
      throw new Error(`exit:${code}`);
    }) as never);
    errSpy = jest.spyOn(console, "error").mockImplementation(() => undefined);
  });
  afterEach(() => {
    exitSpy.mockRestore();
    errSpy.mockRestore();
  });

  it("derives the tables, the SSM parameter and the literal from --env", () => {
    expect(parseArgs(["--env", "dev"])).toEqual({
      env: "dev",
      environmentLiteral: "DEV",
      agentsTable: "citadel-agents-dev",
      pointersTable: "citadel-environment-release-pointers-dev",
      cutoffParameter: "/citadel/governance/effective_at/dev",
    });
  });

  it("lets an explicit table flag win", () => {
    const a = parseArgs(["--env", "dev", "--agents-table", "t1"]);
    expect(a.agentsTable).toBe("t1");
    expect(a.pointersTable).toBe("citadel-environment-release-pointers-dev");
  });

  it("requires --env", () => {
    expect(() => parseArgs([])).toThrow("exit:1");
  });

  it("rejects --apply: the count is read-only", () => {
    expect(() => parseArgs(["--env", "dev", "--apply"])).toThrow("exit:1");
    expect(errSpy.mock.calls[0][0]).toMatch(/read-only/);
  });

  it("rejects an unknown flag and an env that is not a plain name", () => {
    expect(() => parseArgs(["--env", "dev", "--delete"])).toThrow("exit:1");
    expect(() => parseArgs(["--env", "dev; rm"])).toThrow("exit:1");
  });
});

describe("runCountReleaseGateRefusals", () => {
  let log: jest.SpyInstance;
  beforeEach(() => {
    log = jest.spyOn(console, "log").mockImplementation(() => undefined);
  });
  afterEach(() => log.mockRestore());
  const output = (): string => log.mock.calls.map((c) => c[0]).join("\n");

  it("prints the cutoff, one line per agent and a summary", async () => {
    const deps = {
      loadCutoff: jest.fn().mockResolvedValue(CUTOFF),
      loadAgentRows: jest.fn().mockResolvedValue([agent("a1")]),
      pointerExists: jest.fn().mockResolvedValue(false),
    };
    const r = await runCountReleaseGateRefusals(
      {
        env: "dev",
        environmentLiteral: "DEV",
        agentsTable: "citadel-agents-dev",
        pointersTable: "citadel-environment-release-pointers-dev",
        cutoffParameter: "/citadel/governance/effective_at/dev",
      },
      deps,
    );
    expect(r.findings).toHaveLength(1);
    expect(deps.pointerExists).toHaveBeenCalledWith("org-a", "a1");
    expect(output()).toContain(`cutoff:`);
    expect(output()).toContain(CUTOFF);
    expect(output()).toContain("[FINDING] agentId=a1");
    expect(output()).toContain("would be refused:");
    expect(output()).toMatch(/organisation-specific cutoff/);
    expect(output()).not.toContain("cutoff unusable");
  });

  it("says the gate grandfathers nobody when the cutoff is __EMPTY__ and counts the agent", async () => {
    const deps = {
      loadCutoff: jest.fn().mockResolvedValue("__EMPTY__"),
      loadAgentRows: jest.fn().mockResolvedValue([agent("a1")]),
      pointerExists: jest.fn().mockResolvedValue(false),
    };
    const r = await runCountReleaseGateRefusals(
      {
        env: "dev",
        environmentLiteral: "DEV",
        agentsTable: "citadel-agents-dev",
        pointersTable: "citadel-environment-release-pointers-dev",
        cutoffParameter: "/citadel/governance/effective_at/dev",
      },
      deps,
    );
    expect(r.findings).toHaveLength(1);
    expect(output()).toContain(
      "cutoff unusable (__EMPTY__): the gate grandfathers nobody under shadow or strict",
    );
  });
});

describe("AWS requests", () => {
  const source = fs.readFileSync(
    path.resolve(__dirname, "../count-release-gate-refusals.ts"),
    "utf8",
  );

  it("scans with a ProjectionExpression whose every name is an alias or a plain word", async () => {
    const send = jest
      .fn()
      .mockResolvedValueOnce({
        Items: [{ agentId: "a1" }],
        LastEvaluatedKey: { agentId: "a1" },
      })
      .mockResolvedValueOnce({ Items: [{ agentId: "a2" }] });
    const rows = await loadAgentRowsFromTable({ send } as never, "t");
    expect(rows).toEqual([{ agentId: "a1" }, { agentId: "a2" }]);
    expect(send).toHaveBeenCalledTimes(2);
    const input = send.mock.calls[0][0].input;
    expect(input.TableName).toBe("t");
    const names: Record<string, string> = input.ExpressionAttributeNames;
    const tokens = (input.ProjectionExpression as string)
      .split(",")
      .map((t) => t.trim());
    for (const t of tokens) {
      if (t.startsWith("#")) expect(names).toHaveProperty([t]);
      else expect(t).toMatch(/^[A-Za-z][A-Za-z0-9]*$/); // no leading underscore
    }
    expect(Object.values(names)).toContain("_canonicalRecordId");
    expect(Object.values(names)).toContain("name");
    expect(tokens).not.toContain("name");
    expect(send.mock.calls[1][0].input.ExclusiveStartKey).toEqual({
      agentId: "a1",
    });
  });

  it("imports no DynamoDB or SSM write command", () => {
    expect(source).not.toMatch(
      /\b(PutCommand|UpdateCommand|DeleteCommand|BatchWriteCommand|TransactWriteCommand|PutItemCommand|DeleteItemCommand|UpdateItemCommand|PutParameterCommand|DeleteParameterCommand)\b/,
    );
  });

  it("is wired as the release-gate:count-refusals npm script", () => {
    const pkg = JSON.parse(
      fs.readFileSync(path.resolve(__dirname, "../../package.json"), "utf8"),
    );
    expect(pkg.scripts["release-gate:count-refusals"]).toMatch(
      /scripts\/count-release-gate-refusals\.ts/,
    );
  });
});
