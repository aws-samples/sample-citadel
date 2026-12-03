/**
 * Unit tests for sweep-kind-mismatches.ts (CIT-544 / CIT-517).
 *
 * The sweep finds two kinds of rows that sit in the wrong table because a
 * record's kind was never checked:
 *   - apps-table `#META` rows whose registry record is not an app (they list
 *     the agent in Agent Apps), and
 *   - agents-table rows whose registry record is an app (an app projected into
 *     the agent catalogue).
 *
 * Every test uses fakes: a fake DynamoDB document client (it records each
 * command), an injected registry-kind loader and an injected backup writer. No
 * AWS call is made.
 */
import {
  DeleteCommand,
  ScanCommand,
  type DynamoDBDocumentClient,
} from "@aws-sdk/lib-dynamodb";
import {
  classifyRegistryRecord,
  parseArgs,
  planAgentProjectionSweep,
  planAppsMetaSweep,
  runSweep,
  type RegistryKindEntry,
  type SweepDeps,
  type SweepOptions,
} from "../sweep-kind-mismatches";

type Row = Record<string, unknown>;

const APPS = "citadel-apps-dev";
const AGENTS = "citadel-agents-dev";

function kinds(
  ...entries: RegistryKindEntry[]
): Map<string, RegistryKindEntry> {
  return new Map(entries.map((e) => [e.recordId, e]));
}
const entry = (
  recordId: string,
  kind: RegistryKindEntry["kind"],
  explicit = true,
): RegistryKindEntry => ({ recordId, name: `n-${recordId}`, kind, explicit });

describe("classifyRegistryRecord", () => {
  const rec = (descriptor: Record<string, unknown>) => ({
    recordId: "r1",
    name: "rec",
    status: "APPROVED",
    customDescriptorContent: JSON.stringify(descriptor),
  });

  test("an explicit citadelKind wins and is flagged explicit", () => {
    expect(
      classifyRegistryRecord(
        rec({ citadelKind: "agent", manifest: { agentBindings: [] } }),
      ),
    ).toMatchObject({ kind: "agent", explicit: true });
  });

  test("with no stamp the shape decides: tools and no markers is an agent", () => {
    expect(
      classifyRegistryRecord(rec({ manifest: { tools: ["t"] } })),
    ).toMatchObject({ kind: "agent", explicit: false });
  });

  test("with no stamp an app marker means app (hybrid stays app)", () => {
    expect(
      classifyRegistryRecord(
        rec({ manifest: { tools: [], agentBindings: [{ agentId: "a" }] } }),
      ),
    ).toMatchObject({ kind: "app", explicit: false });
  });

  test("a record with no manifest is a tool", () => {
    expect(classifyRegistryRecord(rec({ categories: [] }))).toMatchObject({
      kind: "tool",
      explicit: false,
    });
  });

  test("unparseable content is treated as an agent, never as an app", () => {
    expect(
      classifyRegistryRecord({
        recordId: "r1",
        name: "x",
        status: "DRAFT",
        customDescriptorContent: "{not json",
      }),
    ).toMatchObject({ kind: "agent", explicit: false });
  });
});

describe("planAppsMetaSweep", () => {
  const meta = (appId: string, over: Row = {}): Row => ({
    appId,
    sortId: "METADATA",
    name: `row-${appId}`,
    orgId: "org-1",
    ...over,
  });

  test("targets META rows of agent and tool records, keeps rows of apps", () => {
    const plan = planAppsMetaSweep(
      APPS,
      [meta("a1"), meta("g1"), meta("t1"), meta("g2")],
      kinds(
        entry("a1", "app"),
        entry("g1", "agent"),
        entry("t1", "tool"),
        entry("g2", "agent", false),
      ),
    );

    expect(plan.targets.map((t) => t.key)).toEqual(["g1", "t1", "g2"]);
    expect(plan.kept).toBe(1);
    expect(plan.noRegistryRecord).toBe(0);
    expect(plan.targets[0]).toMatchObject({
      table: APPS,
      keyName: "appId",
      key: "g1",
      name: "row-g1",
      registryKind: "agent",
      condition: {
        expression: "sortId = :meta",
        values: { ":meta": "METADATA" },
      },
    });
    expect(plan.targets[0].reason).toContain("explicit citadelKind");
    expect(plan.targets[2].reason).toContain("inferred from shape");
  });

  test("a META row with no registry record is never a target (reported, not deleted)", () => {
    const plan = planAppsMetaSweep(APPS, [meta("gone")], kinds());
    expect(plan.targets).toEqual([]);
    expect(plan.noRegistryRecord).toBe(1);
  });

  test("rows that are not META rows are ignored", () => {
    const plan = planAppsMetaSweep(
      APPS,
      [{ appId: "g1#APIKEY#k", sortId: "APIKEY#k" }, { appId: "g1" }],
      kinds(entry("g1", "agent")),
    );
    expect(plan.targets).toEqual([]);
    expect(plan.scanned).toBe(0);
  });

  test("the hybrid stamped agent is a target, unstamped hybrid app is kept", () => {
    const plan = planAppsMetaSweep(
      APPS,
      [meta("hyb1"), meta("hyb2")],
      kinds(entry("hyb1", "agent"), entry("hyb2", "app", false)),
    );
    expect(plan.targets.map((t) => t.key)).toEqual(["hyb1"]);
  });
});

describe("planAgentProjectionSweep", () => {
  const agentRow = (agentId: string, over: Row = {}): Row => ({
    agentId,
    name: `row-${agentId}`,
    state: "active",
    ...over,
  });

  test("targets rows whose registry record is an app, keeps agent rows", () => {
    const plan = planAgentProjectionSweep(
      AGENTS,
      [agentRow("app1"), agentRow("agt1")],
      kinds(entry("app1", "app"), entry("agt1", "agent")),
    );

    expect(plan.targets).toHaveLength(1);
    expect(plan.targets[0]).toMatchObject({
      table: AGENTS,
      keyName: "agentId",
      key: "app1",
      name: "row-app1",
      registryKind: "app",
      condition: {
        expression: "#state = :state",
        names: { "#state": "state" },
        values: { ":state": "active" },
      },
    });
    expect(plan.kept).toBe(1);
  });

  test("a row with no state attribute is guarded by attribute_not_exists(state)", () => {
    const row: Row = { agentId: "app1", name: "x" };
    const plan = planAgentProjectionSweep(
      AGENTS,
      [row],
      kinds(entry("app1", "app")),
    );
    expect(plan.targets[0].condition).toEqual({
      expression: "attribute_not_exists(#state)",
      names: { "#state": "state" },
      values: {},
    });
  });

  test("a name-keyed row is matched through registryRecordId or _canonicalRecordId", () => {
    const plan = planAgentProjectionSweep(
      AGENTS,
      [
        agentRow("by-name", { registryRecordId: "app1" }),
        agentRow("pointer", { _canonicalRecordId: "app2" }),
      ],
      kinds(entry("app1", "app"), entry("app2", "app")),
    );
    expect(plan.targets.map((t) => t.key)).toEqual(["by-name", "pointer"]);
  });

  test("rows with no registry record (legacy rows) and rows of tool kind are never targets", () => {
    const plan = planAgentProjectionSweep(
      AGENTS,
      [agentRow("legacy"), agentRow("tool1")],
      kinds(entry("tool1", "tool")),
    );
    expect(plan.targets).toEqual([]);
    expect(plan.noRegistryRecord).toBe(1);
  });
});

describe("parseArgs", () => {
  const base = ["--registry-id", "reg", "--apps-table", APPS];

  test("defaults to a dry run over both sweeps", () => {
    const parsed = parseArgs([...base, "--agents-table", AGENTS]);
    expect(parsed).toMatchObject({
      ok: true,
      options: { apply: false, target: "all", backupDir: undefined },
    });
  });

  test("--apply without --backup-dir is refused", () => {
    const parsed = parseArgs([...base, "--agents-table", AGENTS, "--apply"]);
    expect(parsed.ok).toBe(false);
    expect((parsed as { error: string }).error).toContain("--backup-dir");
  });

  test("--apply with --backup-dir is accepted", () => {
    const parsed = parseArgs([
      ...base,
      "--agents-table",
      AGENTS,
      "--apply",
      "--backup-dir",
      "/safe/dir",
    ]);
    expect(parsed).toMatchObject({
      ok: true,
      options: { apply: true, backupDir: "/safe/dir" },
    });
  });

  test("--apply followed by --dry-run is a dry run again", () => {
    const parsed = parseArgs([
      ...base,
      "--agents-table",
      AGENTS,
      "--apply",
      "--dry-run",
    ]);
    expect(parsed).toMatchObject({ ok: true, options: { apply: false } });
  });

  test("--target limits the sweep and rejects unknown values", () => {
    expect(parseArgs([...base, "--target", "apps-meta"])).toMatchObject({
      ok: true,
      options: { target: "apps-meta" },
    });
    expect(parseArgs([...base, "--target", "everything"]).ok).toBe(false);
  });

  test("an unknown flag and a missing required flag are refused", () => {
    expect(parseArgs([...base, "--bogus"]).ok).toBe(false);
    expect(parseArgs(["--apps-table", APPS]).ok).toBe(false);
  });

  test("the agents table is required unless the sweep is apps-meta only", () => {
    expect(parseArgs(base).ok).toBe(false);
    expect(parseArgs([...base, "--target", "apps-meta"]).ok).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// runSweep with fakes
// ---------------------------------------------------------------------------

interface Harness {
  deps: SweepDeps;
  sent: Array<{ name: string; input: Record<string, unknown> }>;
  events: string[];
  backups: Map<string, string>;
  logs: string[];
}

function harness(
  tables: { apps: Row[]; agents: Row[] },
  registry: RegistryKindEntry[],
  hooks: {
    failBackup?: (file: string) => boolean;
    failDelete?: (key: string) => Error | undefined;
    registryErrors?: number;
  } = {},
): Harness {
  const sent: Harness["sent"] = [];
  const events: string[] = [];
  const backups = new Map<string, string>();
  const logs: string[] = [];
  const docClient = {
    send: async (cmd: {
      constructor: { name: string };
      input: Record<string, unknown>;
    }) => {
      const name = cmd.constructor.name;
      sent.push({ name, input: cmd.input });
      if (cmd instanceof ScanCommand) {
        const rows = cmd.input.TableName === APPS ? tables.apps : tables.agents;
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
      throw new Error(`unexpected command ${name}`);
    },
  } as unknown as DynamoDBDocumentClient;

  const deps: SweepDeps = {
    docClient,
    loadRegistryKinds: async () => ({
      kinds: kinds(...registry),
      errors: hooks.registryErrors ?? 0,
    }),
    writeBackup: async (file, content) => {
      if (hooks.failBackup?.(file)) throw new Error("disk full");
      events.push(`backup:${file}`);
      backups.set(file, content);
    },
    now: () => new Date("2026-12-03T04:05:06.000Z"),
    log: (line) => logs.push(line),
  };
  return { deps, sent, events, backups, logs };
}

const options = (over: Partial<SweepOptions> = {}): SweepOptions => ({
  appsTable: APPS,
  agentsTable: AGENTS,
  apply: false,
  target: "all",
  backupDir: undefined,
  ...over,
});

const TABLES = {
  apps: [
    { appId: "a1", sortId: "METADATA", name: "real app", orgId: "o" },
    { appId: "g1", sortId: "METADATA", name: "agent one", orgId: "o" },
    { appId: "g2", sortId: "METADATA", name: "agent two", orgId: "o" },
    { appId: "legacy", sortId: "METADATA", name: "no record", orgId: "o" },
  ],
  agents: [
    { agentId: "g1", name: "agent one", state: "active" },
    { agentId: "a1", name: "real app", state: "inactive" },
  ],
};
const REGISTRY = [
  entry("a1", "app"),
  entry("g1", "agent"),
  entry("g2", "agent", false),
];

describe("runSweep dry run (default)", () => {
  test("prints every target with table, key, name, registry kind and reason, plus counts", async () => {
    const h = harness(TABLES, REGISTRY);
    const summary = await runSweep(options(), h.deps);

    const targetLines = h.logs.filter((l) => l.startsWith("[target]"));
    expect(targetLines).toHaveLength(3);
    expect(targetLines[0]).toContain(`table=${APPS}`);
    expect(targetLines[0]).toContain("key=g1");
    expect(targetLines[0]).toContain('name="agent one"');
    expect(targetLines[0]).toContain("registryKind=agent");
    expect(targetLines[0]).toContain("reason=");
    expect(targetLines.some((l) => l.includes(`table=${AGENTS}`))).toBe(true);

    expect(summary).toMatchObject({
      mode: "dry-run",
      appsMetaTargets: 2,
      agentProjectionTargets: 1,
      noRegistryRecord: 1,
      deleted: 0,
      errors: 0,
    });
    expect(h.logs.join("\n")).toContain("dry run: nothing was deleted");
  });

  test("sends no write command and writes no backup", async () => {
    const h = harness(TABLES, REGISTRY);
    await runSweep(options(), h.deps);
    expect(h.sent.some((c) => c.name === "DeleteCommand")).toBe(false);
    expect(h.backups.size).toBe(0);
  });

  test("--target agents sweeps only the agents table", async () => {
    const h = harness(TABLES, REGISTRY);
    const summary = await runSweep(options({ target: "agents" }), h.deps);
    expect(summary.appsMetaTargets).toBe(0);
    expect(summary.agentProjectionTargets).toBe(1);
    expect(h.sent.every((c) => c.input.TableName !== APPS)).toBe(true);
  });
});

describe("runSweep --apply", () => {
  const apply = (over: Partial<SweepOptions> = {}) =>
    options({ apply: true, backupDir: "/backups", ...over });

  test("backs up each row to JSON before deleting it", async () => {
    const h = harness(TABLES, REGISTRY);
    const summary = await runSweep(apply(), h.deps);

    expect(summary).toMatchObject({ mode: "apply", deleted: 3, errors: 0 });
    for (const key of ["g1", "g2"]) {
      const b = h.events.findIndex(
        (e) => e.startsWith("backup:") && e.includes(`${APPS}__${key}`),
      );
      const d = h.events.indexOf(`delete:${APPS}:${key}`);
      expect(b).toBeGreaterThanOrEqual(0);
      expect(d).toBeGreaterThan(b);
    }
    const file = [...h.backups.keys()].find((f) => f.includes(`${APPS}__g1`))!;
    expect(file.startsWith("/backups/")).toBe(true);
    expect(file.endsWith(".json")).toBe(true);
    const saved = JSON.parse(h.backups.get(file)!);
    expect(saved).toMatchObject({
      table: APPS,
      key: { appId: "g1" },
      registryKind: "agent",
      backedUpAt: "2026-12-03T04:05:06.000Z",
      item: { appId: "g1", sortId: "METADATA", name: "agent one" },
    });
  });

  test("deletes with a ConditionExpression on the sort key (apps) or the state (agents)", async () => {
    const h = harness(TABLES, REGISTRY);
    await runSweep(apply(), h.deps);

    const deletes = h.sent.filter((c) => c.name === "DeleteCommand");
    const appsDelete = deletes.find((c) => c.input.TableName === APPS)!;
    expect(appsDelete.input.ConditionExpression).toBe("sortId = :meta");
    expect(appsDelete.input.ExpressionAttributeValues).toEqual({
      ":meta": "METADATA",
    });
    const agentsDelete = deletes.find((c) => c.input.TableName === AGENTS)!;
    expect(agentsDelete.input.Key).toEqual({ agentId: "a1" });
    expect(agentsDelete.input.ConditionExpression).toBe("#state = :state");
    expect(agentsDelete.input.ExpressionAttributeNames).toEqual({
      "#state": "state",
    });
    expect(agentsDelete.input.ExpressionAttributeValues).toEqual({
      ":state": "inactive",
    });
  });

  test("only targeted rows are deleted: rows of apps and rows with no registry record stay", async () => {
    const h = harness(TABLES, REGISTRY);
    await runSweep(apply(), h.deps);
    const deleted = h.events.filter((e) => e.startsWith("delete:"));
    expect(deleted.sort()).toEqual(
      [`delete:${APPS}:g1`, `delete:${APPS}:g2`, `delete:${AGENTS}:a1`].sort(),
    );
  });

  test("a failed backup means that row is not deleted and counts as an error", async () => {
    const h = harness(TABLES, REGISTRY, {
      failBackup: (f) => f.includes(`${APPS}__g1`),
    });
    const summary = await runSweep(apply(), h.deps);
    expect(h.events).not.toContain(`delete:${APPS}:g1`);
    expect(h.events).toContain(`delete:${APPS}:g2`);
    expect(summary).toMatchObject({ deleted: 2, errors: 1 });
  });

  test("a row that changed since the scan (conditional check failed) is skipped, not an error", async () => {
    const changed = Object.assign(new Error("conditional"), {
      name: "ConditionalCheckFailedException",
    });
    const h = harness(TABLES, REGISTRY, {
      failDelete: (k) => (k === "g2" ? changed : undefined),
    });
    const summary = await runSweep(apply(), h.deps);
    expect(summary).toMatchObject({
      deleted: 2,
      changedSinceScan: 1,
      errors: 0,
    });
  });

  test("any other delete failure counts as an error and the sweep continues", async () => {
    const h = harness(TABLES, REGISTRY, {
      failDelete: (k) => (k === "g1" ? new Error("throttled") : undefined),
    });
    const summary = await runSweep(apply(), h.deps);
    expect(summary).toMatchObject({ deleted: 2, errors: 1 });
  });

  test("--apply without a backup dir throws before touching anything", async () => {
    const h = harness(TABLES, REGISTRY);
    await expect(
      runSweep(options({ apply: true, backupDir: undefined }), h.deps),
    ).rejects.toThrow(/backup/i);
    expect(h.sent).toHaveLength(0);
  });

  test("registry read errors are counted and make the exit code non-zero, but never create targets", async () => {
    const h = harness(TABLES, [], { registryErrors: 2 });
    const summary = await runSweep(apply(), h.deps);
    expect(summary.errors).toBe(2);
    expect(summary.deleted).toBe(0);
    expect(h.events.filter((e) => e.startsWith("delete:"))).toEqual([]);
  });
});
