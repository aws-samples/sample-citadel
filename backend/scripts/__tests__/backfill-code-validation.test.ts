/**
 * Unit tests for backfill-code-validation.ts (CIT-833, decision B).
 *
 * The script records the code validator's result on existing agent records
 * that have bound code and no result for their current digest. It writes only
 * `codeValidation`, only on DRAFT records (the registry returns any other
 * record to DRAFT on a metadata edit), and never changes code. Every test
 * runs against in-memory stand-ins. Nothing here reaches AWS.
 */
import { createHash } from "crypto";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import type { RegistryRecord } from "../../src/services/registry-service";
import {
  parseArgs,
  runBackfill,
  type RunBackfillOptions,
} from "../backfill-code-validation";

const CODE = "def handler(event, context):\n    return 1\n";
const SHA = createHash("sha256").update(CODE, "utf8").digest("hex");
const REC = "rec000000001";

function meta(extra: Record<string, unknown> = {}): string {
  return JSON.stringify({
    citadelKind: "agent",
    manifest: { name: "a" },
    orgId: "org-1",
    createdBy: "u",
    codeKey: `agents/${REC}/a.py`,
    codeSha256: SHA,
    ...extra,
  });
}

function record(
  id: string,
  status: string,
  extra: Record<string, unknown> = {},
  raw?: string,
): RegistryRecord {
  return {
    recordId: id,
    name: id,
    status,
    customDescriptorContent:
      raw ?? meta({ codeKey: `agents/${id}/a.py`, ...extra }),
  } as RegistryRecord;
}

function harness(
  records: RegistryRecord[],
  over: Partial<RunBackfillOptions> = {},
  readErrors = 0,
) {
  const store = new Map(records.map((r) => [r.recordId, { ...r }]));
  const writes: Array<{ id: string; meta: Record<string, unknown> }> = [];
  const validate = jest.fn(async (_c: string) => ({
    status: "findings" as const,
    findings: ["import of 'subprocess' is not allowed"],
  }));
  const readCode = jest.fn(async (_key: string) => CODE as string | undefined);
  const registry = {
    getResource: jest.fn(async (_t: string, id: string) => store.get(id)),
    serializeCustomMetadata: (m: unknown) => JSON.stringify(m),
    updateResource: jest.fn(
      async (_t: string, id: string, patch: { customMetadata: string }) => {
        writes.push({ id, meta: JSON.parse(patch.customMetadata) });
        return store.get(id);
      },
    ),
  };
  const opts: RunBackfillOptions = {
    registry: registry as unknown as RunBackfillOptions["registry"],
    readRecords: async () => ({ agents: records, errors: readErrors }),
    readCode,
    validate,
    apply: false,
    environment: "dev",
    now: () => new Date("2026-12-16T12:00:00.000Z"),
    ...over,
  };
  return { opts, writes, validate, readCode, registry };
}

describe("runBackfill (CIT-833)", () => {
  beforeEach(() => {
    jest.spyOn(console, "log").mockImplementation(() => undefined);
    jest.spyOn(console, "warn").mockImplementation(() => undefined);
    jest.spyOn(console, "error").mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  it("a dry run reads and counts, and neither validates nor writes", async () => {
    const h = harness([record("d1", "DRAFT"), record("a1", "APPROVED")]);
    const res = await runBackfill(h.opts);
    expect(res.summary).toMatchObject({
      mode: "dry-run",
      candidates: 2,
      wouldFill: 1,
      notDraft: 1,
    });
    expect(h.validate).not.toHaveBeenCalled();
    expect(h.registry.updateResource).not.toHaveBeenCalled();
    expect(res.exitCode).toBe(3);
  });

  it("apply fills a DRAFT record with the findings, bound to its digest", async () => {
    const h = harness([record("d1", "DRAFT")], { apply: true });
    const res = await runBackfill(h.opts);
    expect(h.validate).toHaveBeenCalledWith(CODE);
    expect(h.writes).toHaveLength(1);
    expect(h.writes[0].meta.codeValidation).toEqual({
      codeSha256: SHA,
      status: "findings",
      findings: ["import of 'subprocess' is not allowed"],
      checkedAt: "2026-12-16T12:00:00.000Z",
    });
    expect(res.summary.filled).toBe(1);
    expect(res.exitCode).toBe(0);
  });

  it("keeps the record's other metadata and its code binding as they were", async () => {
    const h = harness([record("d1", "DRAFT", { icon: "kept" })], {
      apply: true,
    });
    await runBackfill(h.opts);
    expect(h.writes[0].meta).toMatchObject({
      icon: "kept",
      codeKey: "agents/d1/a.py",
      codeSha256: SHA,
      orgId: "org-1",
    });
  });

  it("never writes an APPROVED or PENDING_APPROVAL record", async () => {
    const h = harness(
      [record("a1", "APPROVED"), record("p1", "PENDING_APPROVAL")],
      { apply: true },
    );
    const res = await runBackfill(h.opts);
    expect(h.writes).toEqual([]);
    expect(h.validate).not.toHaveBeenCalled();
    expect(res.summary.notDraft).toBe(2);
  });

  it("skips a record whose current status is no longer DRAFT at write time", async () => {
    const h = harness([record("d1", "DRAFT")], { apply: true });
    (h.registry.getResource as jest.Mock).mockResolvedValue(
      record("d1", "APPROVED"),
    );
    const res = await runBackfill(h.opts);
    expect(h.writes).toEqual([]);
    expect(res.summary.skipped).toBe(1);
  });

  it("skips a record whose stored object does not match its digest", async () => {
    const h = harness([record("d1", "DRAFT")], { apply: true });
    h.readCode.mockResolvedValue("something else\n");
    const res = await runBackfill(h.opts);
    expect(h.validate).not.toHaveBeenCalled();
    expect(h.writes).toEqual([]);
    expect(res.summary.skipped).toBe(1);
  });

  it("skips a record whose object is missing", async () => {
    const h = harness([record("d1", "DRAFT")], { apply: true });
    h.readCode.mockResolvedValue(undefined);
    const res = await runBackfill(h.opts);
    expect(h.writes).toEqual([]);
    expect(res.summary.skipped).toBe(1);
  });

  it("does not write when the validator could not be reached", async () => {
    const h = harness([record("d1", "DRAFT")], { apply: true });
    h.validate.mockResolvedValue({
      status: "unchecked",
      findings: [],
    } as never);
    const res = await runBackfill(h.opts);
    expect(h.writes).toEqual([]);
    expect(res.summary.unchecked).toBe(1);
    expect(res.exitCode).toBe(1);
  });

  it("leaves out a record that already has a result for its current digest", async () => {
    const h = harness(
      [
        record("d1", "DRAFT", {
          codeValidation: {
            codeSha256: SHA,
            status: "passed",
            findings: [],
            checkedAt: "t",
          },
        }),
      ],
      { apply: true },
    );
    const res = await runBackfill(h.opts);
    expect(res.summary.candidates).toBe(0);
    expect(res.exitCode).toBe(0);
  });

  it("replaces a result that belongs to other code", async () => {
    const h = harness(
      [
        record("d1", "DRAFT", {
          codeValidation: {
            codeSha256: "f".repeat(64),
            status: "findings",
            findings: ["old"],
            checkedAt: "t",
          },
        }),
      ],
      { apply: true },
    );
    await runBackfill(h.opts);
    expect(h.writes[0].meta.codeValidation).toMatchObject({ codeSha256: SHA });
    expect(JSON.stringify(h.writes[0].meta.codeValidation)).not.toContain(
      "old",
    );
  });

  it("leaves out unbound records, tools and apps", async () => {
    const h = harness(
      [
        record(
          "u1",
          "DRAFT",
          {},
          JSON.stringify({ citadelKind: "agent", manifest: {} }),
        ),
        record(
          "t1",
          "DRAFT",
          {},
          JSON.stringify({
            citadelKind: "tool",
            config: "{}",
            codeKey: "agents/t1/a.py",
            codeSha256: SHA,
          }),
        ),
        record("p1", "DRAFT", { citadelKind: "app" }),
      ],
      { apply: true },
    );
    const res = await runBackfill(h.opts);
    expect(res.summary.candidates).toBe(0);
    expect(h.writes).toEqual([]);
  });

  it("an incomplete registry read changes nothing and exits 1", async () => {
    const h = harness([record("d1", "DRAFT")], { apply: true }, 2);
    const res = await runBackfill(h.opts);
    expect(h.writes).toEqual([]);
    expect(h.validate).not.toHaveBeenCalled();
    expect(res.exitCode).toBe(1);
  });

  it("a failed write stops the run and exits 1", async () => {
    const h = harness([record("d1", "DRAFT"), record("d2", "DRAFT")], {
      apply: true,
    });
    (h.registry.updateResource as jest.Mock).mockRejectedValueOnce(
      new Error("boom"),
    );
    const res = await runBackfill(h.opts);
    expect(res.exitCode).toBe(1);
    expect(res.summary.failed).toBe(1);
    expect(res.summary.notAttempted).toBe(1);
  });

  it("is safe to run twice: the second run finds nothing to fill", async () => {
    const records = [record("d1", "DRAFT")];
    const h = harness(records, { apply: true });
    await runBackfill(h.opts);
    const stored = h.writes[0].meta;
    const second = harness(
      [
        {
          ...records[0],
          customDescriptorContent: JSON.stringify(stored),
        } as RegistryRecord,
      ],
      { apply: true },
    );
    const res = await runBackfill(second.opts);
    expect(res.summary.candidates).toBe(0);
    expect(second.writes).toEqual([]);
  });
});

describe("parseArgs", () => {
  const base = [
    "--environment",
    "dev",
    "--region",
    "us-east-1",
    "--registry-id",
    "reg",
    "--bucket",
    "b",
  ];
  it("defaults to a dry run", () => {
    expect(parseArgs(base, {}).apply).toBe(false);
  });
  it("names the validator function from the environment", () => {
    expect(parseArgs(base, {}).functionName).toBe("citadel-code-validator-dev");
  });
  it("refuses a production environment", () => {
    expect(() =>
      parseArgs(["--environment", "prod", ...base.slice(2)], {}),
    ).toThrow(/production/);
  });
  it("refuses --apply without --ledger", () => {
    expect(() => parseArgs([...base, "--apply"], {})).toThrow(/--ledger/);
  });
  it("refuses an unknown flag", () => {
    expect(() => parseArgs([...base, "--force"], {})).toThrow(/Unknown flag/);
  });
});

describe("ledger", () => {
  it("is written with mode 0600 and holds no code text", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cv-ledger-"));
    const file = path.join(dir, "ledger.json");
    jest.spyOn(console, "log").mockImplementation(() => undefined);
    const h = harness([record("d1", "DRAFT")], {
      apply: true,
      ledgerPath: file,
    });
    await runBackfill(h.opts);
    const text = fs.readFileSync(file, "utf8");
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(text).toContain("d1");
    expect(text).not.toContain("def handler");
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
