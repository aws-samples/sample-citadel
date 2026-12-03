/**
 * Unit tests for the projection orphan sweep.
 *
 * The registry emits no delete signal that registry-sync handles (the GA
 * "Registry Record State changed to <State>" family has no deleted state), so
 * a projection row in the agents or tools table outlives its registry record.
 * The sweep lists the registry, plans the rows whose record is gone and, only
 * when asked, deletes them under a condition.
 *
 * Every test uses fakes: a fake DynamoDB document client and an injected
 * registry id loader. No AWS call is made.
 */
import {
  DeleteCommand,
  ScanCommand,
  type DynamoDBDocumentClient,
} from "@aws-sdk/lib-dynamodb";
import {
  MAX_PROJECTION_ORPHAN_DELETES,
  planProjectionOrphanSweep,
  runProjectionOrphanSweep,
  type ProjectionOrphanDeps,
  type ProjectionOrphanOptions,
} from "../lib/projection-orphan-sweep";

type Row = Record<string, unknown>;

const AGENTS = "citadel-agents-dev";
const TOOLS = "citadel-tools-dev";

describe("planProjectionOrphanSweep", () => {
  const ids = new Set(["live1", "live2"]);

  test("targets projection rows whose registry record is gone and keeps live ones", () => {
    const rows: Row[] = [
      {
        toolId: "live1",
        projectionVersion: 1,
        projectedAt: "t1",
        name: "kept",
      },
      {
        toolId: "lJbrQwRvVZcW",
        projectionVersion: 1,
        projectedAt: "t2",
        name: "gone",
      },
    ];

    const plan = planProjectionOrphanSweep("tool", TOOLS, rows, ids);

    expect(plan.scanned).toBe(2);
    expect(plan.kept).toBe(1);
    expect(plan.targets.map((t) => t.key)).toEqual(["lJbrQwRvVZcW"]);
    expect(plan.targets[0]).toMatchObject({
      table: TOOLS,
      keyName: "toolId",
      name: "gone",
    });
  });

  test("an agent row is a target only when it is keyed by its own record id", () => {
    const rows: Row[] = [
      // recordId-keyed projection row, record deleted
      {
        agentId: "gone1",
        registryRecordId: "gone1",
        projectionVersion: 1,
        projectedAt: "t",
      },
      // name-keyed dual-key row pointing at a deleted record: left alone
      {
        agentId: "Some Name",
        registryRecordId: "gone2",
        projectionVersion: 1,
        projectedAt: "t",
      },
      // seeder pointer row: left alone
      { agentId: "pointer", _canonicalRecordId: "gone3" },
    ];

    const plan = planProjectionOrphanSweep("agent", AGENTS, rows, ids);

    expect(plan.targets.map((t) => t.key)).toEqual(["gone1"]);
    expect(plan.notProjection).toBe(2);
  });

  test("a row with no projectionVersion is never a target", () => {
    const plan = planProjectionOrphanSweep(
      "tool",
      TOOLS,
      [{ toolId: "legacy-name-key" }],
      ids,
    );

    expect(plan.targets).toHaveLength(0);
    expect(plan.notProjection).toBe(1);
  });

  test("the delete is guarded by projectedAt so a row rewritten since the scan is skipped", () => {
    const withStamp = planProjectionOrphanSweep(
      "tool",
      TOOLS,
      [{ toolId: "gone", projectionVersion: 1, projectedAt: "2026-12-01" }],
      ids,
    ).targets[0];
    expect(withStamp.condition).toEqual({
      expression: "#projectedAt = :projectedAt",
      names: { "#projectedAt": "projectedAt" },
      values: { ":projectedAt": "2026-12-01" },
    });

    const noStamp = planProjectionOrphanSweep(
      "tool",
      TOOLS,
      [{ toolId: "gone", projectionVersion: 1 }],
      ids,
    ).targets[0];
    expect(noStamp.condition.expression).toBe(
      "attribute_not_exists(#projectedAt)",
    );
  });
});

interface Harness {
  deps: ProjectionOrphanDeps;
  sent: Array<{ name: string; input: Record<string, unknown> }>;
  events: string[];
  logs: string[];
}

function harness(
  tables: { agents: Row[]; tools: Row[] },
  registryIds: string[] | Error,
  hooks: { failDelete?: (key: string) => Error | undefined } = {},
): Harness {
  const sent: Harness["sent"] = [];
  const events: string[] = [];
  const logs: string[] = [];
  const docClient = {
    send: async (cmd: {
      constructor: { name: string };
      input: Record<string, unknown>;
    }) => {
      sent.push({ name: cmd.constructor.name, input: cmd.input });
      if (cmd instanceof ScanCommand) {
        events.push(`scan:${cmd.input.TableName}`);
        const rows =
          cmd.input.TableName === AGENTS ? tables.agents : tables.tools;
        return { Items: rows.map((r) => ({ ...r })) };
      }
      if (cmd instanceof DeleteCommand) {
        const key = String(
          Object.values(cmd.input.Key as Record<string, unknown>)[0],
        );
        events.push(`delete:${cmd.input.TableName}:${key}`);
        const err = hooks.failDelete?.(key);
        if (err) throw err;
        return {};
      }
      throw new Error(`unexpected command ${cmd.constructor.name}`);
    },
  } as unknown as DynamoDBDocumentClient;

  const deps: ProjectionOrphanDeps = {
    docClient,
    listRegistryRecordIds: async () => {
      events.push("list-registry");
      if (registryIds instanceof Error) throw registryIds;
      return new Set(registryIds);
    },
    log: (line) => logs.push(line),
  };
  return { deps, sent, events, logs };
}

const options = (
  over: Partial<ProjectionOrphanOptions> = {},
): ProjectionOrphanOptions => ({
  agentsTable: AGENTS,
  toolsTable: TOOLS,
  apply: false,
  ...over,
});

const proj = (idAttr: "agentId" | "toolId", id: string): Row => ({
  [idAttr]: id,
  ...(idAttr === "agentId" && { registryRecordId: id }),
  projectionVersion: 1,
  projectedAt: `at-${id}`,
  name: `name-${id}`,
});

const TABLES = {
  agents: [proj("agentId", "liveA"), proj("agentId", "goneA")],
  tools: [proj("toolId", "liveT"), proj("toolId", "goneT")],
};

const deletes = (h: Harness) =>
  h.sent.filter((s) => s.name === "DeleteCommand");

describe("runProjectionOrphanSweep dry run (default)", () => {
  test("counts the orphans per table and sends no delete", async () => {
    const h = harness(TABLES, ["liveA", "liveT"]);

    const summary = await runProjectionOrphanSweep(options(), h.deps);

    expect(summary).toMatchObject({
      mode: "dry-run",
      agentRowsScanned: 2,
      toolRowsScanned: 2,
      agentOrphans: 1,
      toolOrphans: 1,
      deleted: 0,
      refused: 0,
      errors: 0,
    });
    expect(deletes(h)).toHaveLength(0);
    expect(
      h.logs.some((l) => l.includes("would delete") && l.includes("goneT")),
    ).toBe(true);
  });

  test("scans both tables BEFORE it lists the registry, so a record created in between cannot look deleted", async () => {
    const h = harness(TABLES, ["liveA", "liveT"]);

    await runProjectionOrphanSweep(options(), h.deps);

    expect(h.events.indexOf("list-registry")).toBeGreaterThan(
      h.events.indexOf(`scan:${AGENTS}`),
    );
    expect(h.events.indexOf("list-registry")).toBeGreaterThan(
      h.events.indexOf(`scan:${TOOLS}`),
    );
  });
});

describe("runProjectionOrphanSweep --apply", () => {
  test("deletes only the orphans, conditionally, and logs each at INFO", async () => {
    const h = harness(TABLES, ["liveA", "liveT"]);

    const summary = await runProjectionOrphanSweep(
      options({ apply: true }),
      h.deps,
    );

    expect(summary.mode).toBe("apply");
    expect(summary.deleted).toBe(2);
    const sent = deletes(h);
    expect(sent.map((d) => [d.input.TableName, d.input.Key])).toEqual([
      [AGENTS, { agentId: "goneA" }],
      [TOOLS, { toolId: "goneT" }],
    ]);
    expect(sent[1].input.ConditionExpression).toBe(
      "#projectedAt = :projectedAt",
    );
    expect(sent[1].input.ExpressionAttributeValues).toEqual({
      ":projectedAt": "at-goneT",
    });
    expect(h.logs.filter((l) => l.includes("[deleted]"))).toHaveLength(2);
  });

  test("a row rewritten since the scan is skipped, not an error", async () => {
    const h = harness(TABLES, ["liveA", "liveT"], {
      failDelete: () =>
        Object.assign(new Error("changed"), {
          name: "ConditionalCheckFailedException",
        }),
    });

    const summary = await runProjectionOrphanSweep(
      options({ apply: true }),
      h.deps,
    );

    expect(summary.changedSinceScan).toBe(2);
    expect(summary.deleted).toBe(0);
    expect(summary.errors).toBe(0);
  });

  test("any other delete failure counts as an error and the sweep continues", async () => {
    const h = harness(TABLES, ["liveA", "liveT"], {
      failDelete: (key) => (key === "goneA" ? new Error("boom") : undefined),
    });

    const summary = await runProjectionOrphanSweep(
      options({ apply: true }),
      h.deps,
    );

    expect(summary.errors).toBe(1);
    expect(summary.deleted).toBe(1);
  });
});

describe("runProjectionOrphanSweep safety", () => {
  test("a failed registry listing counts one error and deletes nothing", async () => {
    const h = harness(TABLES, new Error("throttled"));

    const summary = await runProjectionOrphanSweep(
      options({ apply: true }),
      h.deps,
    );

    expect(summary.errors).toBe(1);
    expect(summary.agentOrphans).toBe(0);
    expect(summary.toolOrphans).toBe(0);
    expect(deletes(h)).toHaveLength(0);
  });

  test("an empty registry listing next to projection rows is refused, not read as 'everything deleted'", async () => {
    const h = harness(TABLES, []);

    const summary = await runProjectionOrphanSweep(
      options({ apply: true }),
      h.deps,
    );

    expect(summary.refused).toBe(4);
    expect(summary.deleted).toBe(0);
    expect(deletes(h)).toHaveLength(0);
  });

  test("more orphans than the per-run cap is refused under --apply but still counted", async () => {
    const many = Array.from(
      { length: MAX_PROJECTION_ORPHAN_DELETES + 1 },
      (_, i) => proj("toolId", `gone${i}`),
    );
    const h = harness(
      { agents: [], tools: [...many, proj("toolId", "live")] },
      ["live"],
    );

    const summary = await runProjectionOrphanSweep(
      options({ apply: true }),
      h.deps,
    );

    expect(summary.toolOrphans).toBe(MAX_PROJECTION_ORPHAN_DELETES + 1);
    expect(summary.refused).toBe(MAX_PROJECTION_ORPHAN_DELETES + 1);
    expect(summary.deleted).toBe(0);
    expect(deletes(h)).toHaveLength(0);
  });

  test("a failed table scan counts one error and deletes nothing", async () => {
    const h = harness(TABLES, ["liveA", "liveT"]);
    const send = h.deps.docClient.send.bind(h.deps.docClient);
    (h.deps.docClient as unknown as { send: unknown }).send = async (
      cmd: unknown,
    ) => {
      if (cmd instanceof ScanCommand && cmd.input.TableName === TOOLS) {
        throw new Error("AccessDenied");
      }
      return (send as (c: unknown) => Promise<unknown>)(cmd);
    };

    const summary = await runProjectionOrphanSweep(
      options({ apply: true }),
      h.deps,
    );

    expect(summary.errors).toBe(1);
    expect(deletes(h)).toHaveLength(0);
  });
});
