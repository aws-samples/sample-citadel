/**
 * Read-only scan for app agent bindings that cross an organisation boundary
 * (bindings created before the CIT-486 bind-time guard). The script never
 * writes: these tests cover the classification, the CLI contract (no --apply)
 * and that the runner prints counts and ids only.
 */
import * as fs from "fs";
import * as path from "path";
import {
  classifyBindings,
  parseArgs,
  runScanCrossOrgAgentBindings,
  type ScanRecord,
} from "../scan-cross-org-agent-bindings";

const ALL_ORGS = "All Organizations";

function app(
  recordId: string,
  orgId: string | undefined,
  bindings: Array<{ agentId: string }>,
  extra: Record<string, unknown> = {},
): ScanRecord {
  return {
    recordId,
    name: recordId,
    customDescriptorContent: JSON.stringify({
      citadelKind: "app",
      appId: recordId,
      manifest: {
        ...(orgId === undefined ? {} : { orgId }),
        agentBindings: bindings,
      },
      ...extra,
    }),
  };
}

function agent(
  recordId: string,
  orgId: string | undefined,
  kind: "agent" | "app" | "tool" = "agent",
  name = recordId,
): ScanRecord {
  return {
    recordId,
    name,
    customDescriptorContent: JSON.stringify({
      citadelKind: kind,
      ...(orgId === undefined ? {} : { orgId }),
    }),
  };
}

describe("classifyBindings", () => {
  it("passes a binding to an agent in the app's organisation", () => {
    const r = classifyBindings(
      [app("app1", "org-a", [{ agentId: "ag1" }]), agent("ag1", "org-a")],
      new Map(),
    );
    expect(r.counts.ok).toBe(1);
    expect(r.findings).toEqual([]);
  });

  it("passes a binding to an agent shared with All Organizations", () => {
    const r = classifyBindings(
      [app("app1", "org-a", [{ agentId: "ag1" }]), agent("ag1", ALL_ORGS)],
      new Map(),
    );
    expect(r.counts.ok).toBe(1);
  });

  it("reports a binding to an agent in another organisation as cross-org, by ids only", () => {
    const r = classifyBindings(
      [app("app1", "org-a", [{ agentId: "ag1" }]), agent("ag1", "org-b")],
      new Map(),
    );
    expect(r.counts["cross-org"]).toBe(1);
    expect(r.findings).toEqual([
      { appId: "app1", agentId: "ag1", reason: "cross-org" },
    ]);
    expect(JSON.stringify(r)).not.toContain("org-b");
  });

  it("reports an agent with no organisation as agent-no-org (the guard fails closed)", () => {
    const r = classifyBindings(
      [app("app1", "org-a", [{ agentId: "ag1" }]), agent("ag1", undefined)],
      new Map(),
    );
    expect(r.findings[0].reason).toBe("agent-no-org");
  });

  it("reports a bound record that is not an agent", () => {
    const r = classifyBindings(
      [
        app("app1", "org-a", [{ agentId: "ag1" }]),
        agent("ag1", "org-a", "tool"),
      ],
      new Map(),
    );
    expect(r.findings[0].reason).toBe("not-agent");
  });

  it("resolves a binding by agent name as well as by record id", () => {
    const r = classifyBindings(
      [
        app("app1", "org-a", [{ agentId: "friendly" }]),
        agent("ag1", "org-b", "agent", "friendly"),
      ],
      new Map(),
    );
    expect(r.findings[0]).toEqual({
      appId: "app1",
      agentId: "friendly",
      reason: "cross-org",
    });
  });

  it("reports a binding that matches several records by name as ambiguous", () => {
    const r = classifyBindings(
      [
        app("app1", "org-a", [{ agentId: "dup" }]),
        agent("ag1", "org-a", "agent", "dup"),
        agent("ag2", "org-b", "agent", "dup"),
      ],
      new Map(),
    );
    expect(r.findings[0].reason).toBe("ambiguous");
  });

  it("checks a binding with no registry record against the legacy agents table", () => {
    const legacy = new Map<string, string | undefined>([
      ["old-ok", "org-a"],
      ["old-foreign", "org-b"],
      ["old-orphan", undefined],
    ]);
    const r = classifyBindings(
      [
        app("app1", "org-a", [
          { agentId: "old-ok" },
          { agentId: "old-foreign" },
          { agentId: "old-orphan" },
        ]),
      ],
      legacy,
    );
    expect(r.counts.ok).toBe(1);
    expect(r.findings.map((f) => f.reason).sort()).toEqual([
      "legacy-cross-org",
      "legacy-no-org",
    ]);
  });

  it("reports a binding found nowhere as unresolved", () => {
    const r = classifyBindings(
      [app("app1", "org-a", [{ agentId: "ghost" }])],
      new Map(),
    );
    expect(r.findings[0].reason).toBe("unresolved");
  });

  it("reports an app with no organisation once, as app-org-unknown", () => {
    const r = classifyBindings(
      [
        app("app1", undefined, [{ agentId: "ag1" }, { agentId: "ag2" }]),
        agent("ag1", "org-a"),
        agent("ag2", "org-a"),
      ],
      new Map(),
    );
    expect(r.counts["app-org-unknown"]).toBe(1);
    expect(r.findings).toEqual([
      { appId: "app1", agentId: "", reason: "app-org-unknown" },
    ]);
  });

  it("takes the app organisation from the top-level descriptor when the manifest has none", () => {
    const a = app("app1", undefined, [{ agentId: "ag1" }], { orgId: "org-a" });
    const r = classifyBindings([a, agent("ag1", "org-a")], new Map());
    expect(r.counts.ok).toBe(1);
  });

  it("ignores records that are not apps and apps without bindings", () => {
    const r = classifyBindings(
      [agent("ag1", "org-a"), app("app1", "org-a", [])],
      new Map(),
    );
    expect(r.appsScanned).toBe(1);
    expect(r.bindingsScanned).toBe(0);
  });
});

const directory = (live: string[], deletedNames: string[] = []) => ({
  live: live.map((name) => ({ orgId: `u-${name}`, name })),
  deletedNames,
});

describe("classifyBindings: organisation ids that differ by case", () => {
  const records = [
    app("app1", "default", [{ agentId: "ag1" }]),
    agent("ag1", "Default"),
  ];

  it("passes the four-app shape when the live organisations prove one org", () => {
    const r = classifyBindings(records, new Map(), directory(["Default"]));
    expect(r.counts.ok).toBe(1);
    expect(r.findings).toEqual([]);
  });

  it("passes a legacy row whose organisation differs only by case", () => {
    const r = classifyBindings(
      [app("app1", "default", [{ agentId: "legacy1" }])],
      new Map([["legacy1", "Default"]]),
      directory(["Default"]),
    );
    expect(r.counts.ok).toBe(1);
  });

  it("reports cross-org when the live organisations hold both spellings", () => {
    const r = classifyBindings(
      records,
      new Map(),
      directory(["Default", "default"]),
    );
    expect(r.counts["cross-org"]).toBe(1);
  });

  it("reports cross-org when the agent org is a deleted organisation's name (CIT-589)", () => {
    const r = classifyBindings(
      records,
      new Map(),
      directory(["default"], ["Default"]),
    );
    expect(r.counts["cross-org"]).toBe(1);
  });

  it("reports cross-org when no organisation list was given (exact compare only)", () => {
    const r = classifyBindings(records, new Map());
    expect(r.counts["cross-org"]).toBe(1);
  });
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

  it("parses the registry id, the optional legacy table and the delay", () => {
    expect(
      parseArgs([
        "--registry-id",
        "reg1",
        "--agents-table",
        "agents",
        "--delay-ms",
        "10",
      ]),
    ).toEqual({ registryId: "reg1", agentsTable: "agents", delayMs: 10 });
  });

  it("parses the optional organisations table", () => {
    expect(
      parseArgs(["--registry-id", "reg1", "--organisations-table", "orgs"])
        .organisationsTable,
    ).toBe("orgs");
  });

  it("refuses --apply: the scan is read-only", () => {
    expect(() => parseArgs(["--registry-id", "reg1", "--apply"])).toThrow(
      "exit:1",
    );
    expect(errSpy.mock.calls.flat().join(" ")).toMatch(/read-only/i);
  });

  it("accepts --dry-run as a no-op", () => {
    expect(parseArgs(["--registry-id", "reg1", "--dry-run"]).registryId).toBe(
      "reg1",
    );
  });

  it("requires --registry-id", () => {
    expect(() => parseArgs([])).toThrow("exit:1");
  });
});

describe("runScanCrossOrgAgentBindings", () => {
  it("prints counts and ids and never organisation values", async () => {
    const lines: string[] = [];
    const log = jest
      .spyOn(console, "log")
      .mockImplementation((...a: unknown[]) => {
        lines.push(a.join(" "));
      });
    const result = await runScanCrossOrgAgentBindings(
      { registryId: "reg1", agentsTable: undefined, delayMs: 0 },
      {
        loadRecords: async () => ({
          records: [
            app("app1", "org-secret-a", [{ agentId: "ag1" }]),
            agent("ag1", "org-secret-b"),
          ],
          errors: 0,
        }),
        loadLegacyOrgs: async () => new Map(),
      },
    );
    log.mockRestore();

    expect(result.counts["cross-org"]).toBe(1);
    const out = lines.join("\n");
    expect(out).toContain("appId=app1");
    expect(out).toContain("agentId=ag1");
    expect(out).toContain("cross-org");
    expect(out).not.toContain("org-secret");
  });

  it("loads the live organisations once and applies them to the classification", async () => {
    const log = jest.spyOn(console, "log").mockImplementation(() => undefined);
    const loadOrgDirectory = jest.fn(async () => directory(["Default"]));
    const result = await runScanCrossOrgAgentBindings(
      {
        registryId: "reg1",
        agentsTable: undefined,
        organisationsTable: "orgs",
        delayMs: 0,
      },
      {
        loadRecords: async () => ({
          records: [
            app("app1", "default", [{ agentId: "ag1" }]),
            agent("ag1", "Default"),
          ],
          errors: 0,
        }),
        loadLegacyOrgs: async () => new Map(),
        loadOrgDirectory,
      },
    );
    log.mockRestore();

    expect(loadOrgDirectory).toHaveBeenCalledTimes(1);
    expect(result.counts.ok).toBe(1);
  });

  it("counts a failed record read as an error", async () => {
    const log = jest.spyOn(console, "log").mockImplementation(() => undefined);
    const result = await runScanCrossOrgAgentBindings(
      { registryId: "reg1", agentsTable: undefined, delayMs: 0 },
      {
        loadRecords: async () => ({ records: [], errors: 2 }),
        loadLegacyOrgs: async () => new Map(),
      },
    );
    log.mockRestore();
    expect(result.errors).toBe(2);
  });
});

describe("read-only by construction", () => {
  it("the script source references no write API", () => {
    const src = fs.readFileSync(
      path.join(__dirname, "..", "scan-cross-org-agent-bindings.ts"),
      "utf8",
    );
    expect(src).not.toMatch(
      /\b(UpdateCommand|PutCommand|DeleteCommand|BatchWriteCommand|TransactWriteCommand|updateResource|createResource|deleteResource|UpdateRegistryRecordCommand|CreateRegistryRecordCommand|DeleteRegistryRecordCommand)\b/,
    );
  });
});
