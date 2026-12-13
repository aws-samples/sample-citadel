/**
 * Read-only report: agents-table rows whose registryStatus differs from the
 * registry record's status (CIT-780). Covers the pure comparison, the CLI
 * contract (no --apply), and that the runner issues only reads.
 */
import * as fs from "fs";
import * as path from "path";
import { ScanCommand } from "@aws-sdk/lib-dynamodb";
import {
  findRowsBehindRegistry,
  loadAgentRows,
  parseArgs,
  runReport,
  type AgentRow,
} from "../report-registry-status-drift";

const REC_A = "RecAAAAAAAA1";
const REC_B = "RecBBBBBBBB2";

describe("findRowsBehindRegistry", () => {
  it("reports a row whose status differs from the registry's", async () => {
    const rows: AgentRow[] = [
      { agentId: REC_A, registryStatus: "PENDING_APPROVAL", state: "pending" },
      { agentId: REC_B, registryStatus: "APPROVED", state: "active" },
    ];
    const status: Record<string, string | null> = {
      [REC_A]: "APPROVED",
      [REC_B]: "APPROVED",
    };
    const r = await findRowsBehindRegistry(rows, async (id) => status[id]);
    expect(r.behind).toEqual([
      {
        agentId: REC_A,
        recordId: REC_A,
        rowStatus: "PENDING_APPROVAL",
        registryStatus: "APPROVED",
      },
    ]);
    expect(r.checked).toBe(2);
  });

  it("looks up a name-keyed row by its registryRecordId", async () => {
    const seen: string[] = [];
    const r = await findRowsBehindRegistry(
      [
        {
          agentId: "my-agent",
          registryRecordId: REC_A,
          registryStatus: "DRAFT",
        },
      ],
      async (id) => {
        seen.push(id);
        return "DRAFT";
      },
    );
    expect(seen).toEqual([REC_A]);
    expect(r.behind).toEqual([]);
  });

  it("skips a legacy slug-keyed row with no registry record", async () => {
    const lookup = jest.fn(async () => "APPROVED");
    const r = await findRowsBehindRegistry(
      [{ agentId: "legacy-slug", registryStatus: "DRAFT" }],
      lookup,
    );
    expect(lookup).not.toHaveBeenCalled();
    expect(r.skippedLegacy).toBe(1);
  });

  it("counts a record missing from the registry and a lookup error, and reports neither as behind", async () => {
    const r = await findRowsBehindRegistry(
      [
        { agentId: REC_A, registryStatus: "APPROVED" },
        { agentId: REC_B, registryStatus: "APPROVED" },
      ],
      async (id) => {
        if (id === REC_A) return null;
        throw new Error("throttled");
      },
    );
    expect(r.missingInRegistry).toBe(1);
    expect(r.errors).toBe(1);
    expect(r.behind).toEqual([]);
  });

  it("reports a row with no registryStatus at all", async () => {
    const r = await findRowsBehindRegistry(
      [{ agentId: REC_A }],
      async () => "APPROVED",
    );
    expect(r.behind).toHaveLength(1);
    expect(r.behind[0].rowStatus).toBeUndefined();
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

  it("requires --table and --registry-id", () => {
    expect(parseArgs(["--table", "t", "--registry-id", "r"])).toEqual({
      table: "t",
      registryId: "r",
    });
    expect(() => parseArgs(["--table", "t"])).toThrow("exit:1");
    expect(() => parseArgs(["--registry-id", "r"])).toThrow("exit:1");
  });

  it("refuses --apply: the report is read-only", () => {
    expect(() =>
      parseArgs(["--table", "t", "--registry-id", "r", "--apply"]),
    ).toThrow("exit:1");
    expect(errSpy.mock.calls.flat().join(" ")).toMatch(/read-only/i);
  });
});

describe("read-only", () => {
  it("loadAgentRows sends only ScanCommand and follows LastEvaluatedKey", async () => {
    const sent: unknown[] = [];
    const pages = [
      { Items: [{ agentId: "a" }], LastEvaluatedKey: { agentId: "a" } },
      { Items: [{ agentId: "b" }] },
    ];
    const client = {
      send: jest.fn(async (cmd: unknown) => {
        sent.push(cmd);
        return pages[sent.length - 1];
      }),
    };
    const rows = await loadAgentRows(client, "t");
    expect(rows).toEqual([{ agentId: "a" }, { agentId: "b" }]);
    expect(sent.every((c) => c instanceof ScanCommand)).toBe(true);
  });

  it("runReport prints the rows behind and returns the result without writing", async () => {
    const lines: string[] = [];
    const log = jest
      .spyOn(console, "log")
      .mockImplementation((m) => void lines.push(String(m)));
    try {
      const r = await runReport(
        { table: "t", registryId: "r" },
        {
          loadRows: async () => [
            { agentId: REC_A, registryStatus: "PENDING_APPROVAL" },
          ],
          getRegistryStatus: async () => "APPROVED",
        },
      );
      expect(r.behind).toHaveLength(1);
      expect(lines.join("\n")).toContain(
        `agentId=${REC_A} row=PENDING_APPROVAL registry=APPROVED`,
      );
    } finally {
      log.mockRestore();
    }
  });

  it("the script source names no write command and no registry write call", () => {
    const src = fs.readFileSync(
      path.join(__dirname, "..", "report-registry-status-drift.ts"),
      "utf8",
    );
    expect(src).not.toMatch(/\b(Put|Update|Delete|BatchWrite)Command\b/);
    expect(src).not.toMatch(/\.(approve|submit|update|delete)\w*Resource\(/);
  });
});
