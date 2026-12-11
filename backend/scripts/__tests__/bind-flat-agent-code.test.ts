/**
 * Unit tests for bind-flat-agent-code.ts (CIT-761, decision bf8539cc, option C).
 *
 * The script copies the code of an unbound tenant agent from the shared flat
 * key `agents/<basename>` to the record's own key `agents/<recordId>/<basename>`
 * and stamps the key and digest on the registry record. Every test runs against
 * in-memory stand-ins for S3, DynamoDB and the registry. Nothing here reaches
 * AWS.
 */
import { createHash } from "crypto";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { spawnSync } from "child_process";
import {
  CopyObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
} from "@aws-sdk/client-s3";
import { ScanCommand } from "@aws-sdk/lib-dynamodb";

import { agentCodeBindingFromFields } from "../../src/utils/agent-code-key";
import {
  parseArgs,
  reportFatal,
  runBind,
  type RunBindOptions,
} from "../bind-flat-agent-code";

const ORG = "org-one";
const OTHER_ORG = "org-two";
const BUCKET = "test-code-bucket";
const TABLE = "citadel-agents-dev";

const REC_A = "11111111-1111-4111-8111-111111111111";
const REC_B = "22222222-2222-4222-8222-222222222222";
const REC_C = "33333333-3333-4333-8333-333333333333";

const sha = (b: Buffer | string) =>
  createHash("sha256").update(b).digest("hex");

// ---------------------------------------------------------------------------
// In-memory world
// ---------------------------------------------------------------------------

interface RegRec {
  recordId: string;
  name: string;
  status: string;
  meta: Record<string, unknown>;
}

interface World {
  events: string[];
  objects: Map<string, Buffer>;
  rows: Record<string, unknown>[];
  registry: Map<string, RegRec>;
  /** Registry never demotes an approved record. */
  noDemote: boolean;
  /** Makes the next stamp write throw once. */
  failStampFor: Set<string>;
  /** Makes getResource throw for these ids. */
  failGetFor: Set<string>;
  doWrites: number;
}

function newWorld(): World {
  return {
    events: [],
    objects: new Map(),
    rows: [],
    registry: new Map(),
    noDemote: false,
    failStampFor: new Set(),
    failGetFor: new Set(),
    doWrites: 0,
  };
}

function addAgent(
  w: World,
  recordId: string,
  opts: {
    status?: string;
    filename?: string | null;
    org?: string;
    rowExtra?: Record<string, unknown>;
    meta?: Record<string, unknown>;
    configAsString?: boolean;
    name?: string;
  } = {},
): void {
  const org = opts.org ?? ORG;
  const filename = opts.filename === undefined ? "agent.py" : opts.filename;
  const config = filename === null ? {} : { filename };
  w.rows.push({
    agentId: recordId,
    name: opts.name ?? `agent-${recordId.slice(0, 4)}`,
    orgId: org,
    registryRecordId: recordId,
    config: opts.configAsString ? JSON.stringify(config) : config,
    ...(opts.rowExtra ?? {}),
  });
  w.registry.set(recordId, {
    recordId,
    name: `agent-${recordId.slice(0, 4)}`,
    status: opts.status ?? "DRAFT",
    meta: {
      orgId: org,
      citadelKind: "agent",
      manifest: { tools: [] },
      ...(opts.meta ?? {}),
    },
  });
}

function put(w: World, key: string, body: string): void {
  w.objects.set(key, Buffer.from(body));
}

function s3Stub(w: World) {
  return {
    send: async (cmd: unknown) => {
      if (cmd instanceof HeadObjectCommand) {
        const key = cmd.input.Key!;
        const o = w.objects.get(key);
        if (!o)
          throw Object.assign(new Error("NotFound"), { name: "NotFound" });
        return {
          ContentLength: o.length,
          ETag: `"etag-${sha(o).slice(0, 8)}"`,
        };
      }
      if (cmd instanceof GetObjectCommand) {
        const key = cmd.input.Key!;
        const o = w.objects.get(key);
        if (!o)
          throw Object.assign(new Error("NoSuchKey"), { name: "NoSuchKey" });
        return {
          Body: { transformToByteArray: async () => new Uint8Array(o) },
        };
      }
      if (cmd instanceof CopyObjectCommand) {
        const src = decodeURIComponent(
          cmd.input.CopySource!.replace(`${BUCKET}/`, ""),
        );
        const o = w.objects.get(src);
        if (!o)
          throw Object.assign(new Error("NoSuchKey"), { name: "NoSuchKey" });
        w.events.push(`copy:${cmd.input.Key}`);
        w.objects.set(cmd.input.Key!, Buffer.from(o));
        return {};
      }
      throw new Error(
        `unexpected S3 command ${(cmd as object).constructor.name}`,
      );
    },
  };
}

function docStub(w: World) {
  return {
    send: async (cmd: unknown) => {
      if (cmd instanceof ScanCommand) return { Items: w.rows };
      w.doWrites++;
      throw new Error("the script must not write to the agents table");
    },
  };
}

function registryStub(w: World) {
  const rec = (id: string) => {
    const r = w.registry.get(id);
    if (!r) return undefined;
    return {
      recordId: r.recordId,
      name: r.name,
      status: r.status,
      customDescriptorContent: JSON.stringify(r.meta),
    };
  };
  return {
    getResource: async (_t: string, id: string) => {
      if (w.failGetFor.has(id)) throw new Error("registry get failed");
      return rec(id);
    },
    updateResource: async (
      _t: string,
      id: string,
      patch: { customMetadata: string },
    ) => {
      const r = w.registry.get(id)!;
      const meta = JSON.parse(patch.customMetadata) as Record<string, unknown>;
      const isStamp = typeof meta.codeKey === "string";
      if (isStamp && w.failStampFor.has(id)) {
        w.failStampFor.delete(id);
        throw new Error("registry update failed");
      }
      w.events.push(`${isStamp ? "stamp" : "invalidate"}:${id}`);
      r.meta = meta;
      if (!w.noDemote && r.status !== "DRAFT") r.status = "DRAFT";
      return rec(id)!;
    },
    serializeCustomMetadata: (m: unknown) => JSON.stringify(m),
    mapToAgentConfig: (r: { customDescriptorContent?: string }) => ({
      orgId: (
        JSON.parse(r.customDescriptorContent ?? "{}") as { orgId?: string }
      ).orgId,
    }),
  };
}

let tmp: string;
beforeEach(() => {
  tmp = fs.mkdtempSync(
    path.join(process.env.TMPDIR ?? os.tmpdir(), "bind-flat-"),
  );
});
afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

function opts(w: World, over: Partial<RunBindOptions> = {}): RunBindOptions {
  return {
    doc: docStub(w) as never,
    s3: s3Stub(w) as never,
    registry: registryStub(w) as never,
    table: TABLE,
    bucket: BUCKET,
    organisation: ORG,
    apply: true,
    ledgerPath: path.join(tmp, "ledger.json"),
    sleepMs: 0,
    ...over,
  };
}

function ledger(over?: string) {
  return JSON.parse(
    fs.readFileSync(over ?? path.join(tmp, "ledger.json"), "utf8"),
  ) as {
    runs: { mode: string; records: Record<string, unknown>[] }[];
  };
}

function lastRecords(over?: string) {
  const l = ledger(over);
  return l.runs[l.runs.length - 1].records;
}

function boundMeta(w: World, id: string) {
  return w.registry.get(id)!.meta as { codeKey?: string; codeSha256?: string };
}

beforeEach(() => {
  jest.spyOn(console, "log").mockImplementation(() => undefined);
  jest.spyOn(console, "error").mockImplementation(() => undefined);
});
afterEach(() => jest.restoreAllMocks());

// ---------------------------------------------------------------------------
// Arguments
// ---------------------------------------------------------------------------

describe("parseArgs", () => {
  const base = [
    "--environment",
    "dev",
    "--org",
    ORG,
    "--region",
    "eu-west-1",
    "--registry-id",
    "reg-1",
    "--bucket",
    BUCKET,
  ];

  it("accepts a dry run with the required arguments", () => {
    const a = parseArgs(base, {});
    expect(a.apply).toBe(false);
    expect(a.table).toBe("citadel-agents-dev");
    expect(a.organisation).toBe(ORG);
  });

  it("requires --ledger with --apply", () => {
    expect(() => parseArgs([...base, "--apply"], {})).toThrow(/--ledger/);
    expect(
      parseArgs([...base, "--apply", "--ledger", "/x/l.json"], {}).apply,
    ).toBe(true);
  });

  it.each(["prod", "production", "Prod-eu", "PROD2"])(
    "refuses the production environment name %s",
    (name) => {
      const argv = base.map((v) => (v === "dev" ? name : v));
      expect(() => parseArgs(argv, {})).toThrow(/production/i);
    },
  );

  it("does not refuse a name that merely contains prod", () => {
    const argv = base.map((v) => (v === "dev" ? "nonprod" : v));
    expect(parseArgs(argv, {}).environment).toBe("nonprod");
  });

  it("refuses a missing --org", () => {
    const argv = base.filter(
      (v, i) => !(v === "--org" || base[i - 1] === "--org"),
    );
    expect(() => parseArgs(argv, {})).toThrow(/--org is required/);
  });

  it.each(["All Organizations", " all organizations ", ""])(
    "refuses the all-organisations sentinel or blank org %p",
    (org) => {
      const argv = base.map((v) => (v === ORG ? org : v));
      expect(() => parseArgs(argv, {})).toThrow();
    },
  );

  it("refuses a missing environment, an unknown flag and a missing region", () => {
    expect(() => parseArgs(["--org", ORG], {})).toThrow(
      /--environment is required/,
    );
    expect(() => parseArgs([...base, "--nope"], {})).toThrow(/Unknown flag/);
    const noRegion = base.filter(
      (v, i) => !(v === "--region" || base[i - 1] === "--region"),
    );
    expect(() => parseArgs(noRegion, {})).toThrow(/Region required/);
  });

  it("falls back to REGISTRY_ID and AGENT_BUCKET_NAME from the environment", () => {
    const argv = [
      "--environment",
      "dev",
      "--org",
      ORG,
      "--region",
      "eu-west-1",
    ];
    const a = parseArgs(argv, { REGISTRY_ID: "r", AGENT_BUCKET_NAME: "b" });
    expect(a.registryId).toBe("r");
    expect(a.bucket).toBe("b");
    expect(() => parseArgs(argv, {})).toThrow(/registry/i);
  });
});

// ---------------------------------------------------------------------------
// Dry run
// ---------------------------------------------------------------------------

describe("dry run", () => {
  it("writes nothing to S3, the registry or the table, and reports what it would do", async () => {
    const w = newWorld();
    addAgent(w, REC_A, { status: "APPROVED" });
    put(w, "agents/agent.py", "print('a')");

    const r = await runBind(opts(w, { apply: false }));

    expect(w.events).toEqual([]);
    expect(w.doWrites).toBe(0);
    expect(w.registry.get(REC_A)!.status).toBe("APPROVED");
    expect(boundMeta(w, REC_A).codeKey).toBeUndefined();
    expect(r.exitCode).toBe(3);
    expect(r.summary.wouldBind).toBe(1);
    const rec = lastRecords()[0];
    expect(rec.recordId).toBe(REC_A);
    expect(rec.action).toBe("would-bind");
    expect(rec.statusBefore).toBe("APPROVED");
    expect(rec.digest).toBe(sha("print('a')"));
  });

  it("exits 0 when nothing is bindable", async () => {
    const w = newWorld();
    const r = await runBind(opts(w, { apply: false }));
    expect(r.exitCode).toBe(0);
  });

  it("writes no ledger when --ledger is not given", async () => {
    const w = newWorld();
    addAgent(w, REC_A);
    put(w, "agents/agent.py", "x");
    await runBind(opts(w, { apply: false, ledgerPath: undefined }));
    expect(fs.readdirSync(tmp)).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Apply
// ---------------------------------------------------------------------------

describe("--apply", () => {
  it("demotes, copies, stamps, then reads back, in that order", async () => {
    const w = newWorld();
    addAgent(w, REC_A, { status: "APPROVED" });
    put(w, "agents/agent.py", "print('a')");

    const r = await runBind(opts(w));

    expect(w.events).toEqual([
      `invalidate:${REC_A}`,
      `copy:agents/${REC_A}/agent.py`,
      `stamp:${REC_A}`,
    ]);
    expect(r.exitCode).toBe(0);
    expect(w.registry.get(REC_A)!.status).toBe("DRAFT");
    expect(boundMeta(w, REC_A)).toMatchObject({
      codeKey: `agents/${REC_A}/agent.py`,
      codeSha256: sha("print('a')"),
    });
    expect(w.objects.get(`agents/${REC_A}/agent.py`)!.toString()).toBe(
      "print('a')",
    );
    const rec = lastRecords()[0];
    expect(rec).toMatchObject({
      recordId: REC_A,
      basename: "agent.py",
      digest: sha("print('a')"),
      statusBefore: "APPROVED",
      statusAfter: "DRAFT",
      action: "bound",
    });
  });

  it("returns a PENDING_APPROVAL record to DRAFT too", async () => {
    const w = newWorld();
    addAgent(w, REC_A, { status: "PENDING_APPROVAL" });
    put(w, "agents/agent.py", "x");
    await runBind(opts(w));
    expect(w.events[0]).toBe(`invalidate:${REC_A}`);
    expect(w.registry.get(REC_A)!.status).toBe("DRAFT");
  });

  it("does not demote a DRAFT record: only copy and stamp", async () => {
    const w = newWorld();
    addAgent(w, REC_A, { status: "DRAFT" });
    put(w, "agents/agent.py", "x");
    await runBind(opts(w));
    expect(w.events).toEqual([
      `copy:agents/${REC_A}/agent.py`,
      `stamp:${REC_A}`,
    ]);
  });

  it("never deletes or changes the flat object and never writes the table", async () => {
    const w = newWorld();
    addAgent(w, REC_A);
    put(w, "agents/agent.py", "orig");
    await runBind(opts(w));
    expect(w.objects.get("agents/agent.py")!.toString()).toBe("orig");
    expect(w.doWrites).toBe(0);
  });

  it("does not stamp an approved record the registry does not demote", async () => {
    const w = newWorld();
    w.noDemote = true;
    addAgent(w, REC_A, { status: "APPROVED" });
    put(w, "agents/agent.py", "x");

    const r = await runBind(opts(w));

    expect(w.events).toEqual([`invalidate:${REC_A}`]);
    expect(w.objects.has(`agents/${REC_A}/agent.py`)).toBe(false);
    expect(boundMeta(w, REC_A).codeKey).toBeUndefined();
    expect(r.exitCode).toBe(1);
    expect(r.summary.failed).toBe(1);
    expect(lastRecords()[0].action).toBe("failed");
  });

  it("copies a basename shared by two records once for each", async () => {
    const w = newWorld();
    addAgent(w, REC_A, { filename: "shared.py" });
    addAgent(w, REC_B, { filename: "shared.py" });
    put(w, "agents/shared.py", "same");

    await runBind(opts(w));

    expect(w.objects.get(`agents/${REC_A}/shared.py`)!.toString()).toBe("same");
    expect(w.objects.get(`agents/${REC_B}/shared.py`)!.toString()).toBe("same");
    expect(boundMeta(w, REC_A).codeKey).toBe(`agents/${REC_A}/shared.py`);
    expect(boundMeta(w, REC_B).codeKey).toBe(`agents/${REC_B}/shared.py`);
  });

  it("uses the basename of a filename with a directory part", async () => {
    const w = newWorld();
    addAgent(w, REC_A, { filename: "sub/dir/tool.py" });
    put(w, "agents/tool.py", "t");
    await runBind(opts(w));
    expect(boundMeta(w, REC_A).codeKey).toBe(`agents/${REC_A}/tool.py`);
  });

  it("reads config stored as a JSON string", async () => {
    const w = newWorld();
    addAgent(w, REC_A, { configAsString: true });
    put(w, "agents/agent.py", "x");
    await runBind(opts(w));
    expect(boundMeta(w, REC_A).codeKey).toBe(`agents/${REC_A}/agent.py`);
  });
});

// ---------------------------------------------------------------------------
// Selection and skips
// ---------------------------------------------------------------------------

describe("selection", () => {
  it("reports a row whose flat file is missing and a row with no file name, and leaves them alone", async () => {
    const w = newWorld();
    addAgent(w, REC_A, { status: "APPROVED", filename: "gone.py" });
    addAgent(w, REC_B, { status: "APPROVED", filename: null });

    const r = await runBind(opts(w));

    expect(w.events).toEqual([]);
    expect(w.registry.get(REC_A)!.status).toBe("APPROVED");
    expect(w.registry.get(REC_B)!.status).toBe("APPROVED");
    expect(r.summary.notBindable).toBe(2);
    const reasons = lastRecords().map((x) => x.reason);
    expect(reasons).toEqual(
      expect.arrayContaining(["flat-object-missing", "no-file-name"]),
    );
    expect(r.exitCode).toBe(0);
  });

  it("reports an unsafe file name as not bindable", async () => {
    const w = newWorld();
    addAgent(w, REC_A, { filename: "../etc/x.py" });
    const r = await runBind(opts(w));
    expect(r.summary.notBindable).toBe(1);
    expect(w.events).toEqual([]);
  });

  it("never touches seeded, sentinel, other-organisation, pointer or already bound rows", async () => {
    const w = newWorld();
    put(w, "agents/agent.py", "x");
    addAgent(w, REC_A, {
      rowExtra: { createdBy: "seedConfig", projectionVersion: 1 },
    });
    addAgent(w, REC_B, { org: "All Organizations" });
    addAgent(w, REC_C, { org: OTHER_ORG });
    const D = "44444444-4444-4444-8444-444444444444";
    const E = "55555555-5555-4555-8555-555555555555";
    const F = "66666666-6666-4666-8666-666666666666";
    addAgent(w, D, { rowExtra: { _canonicalRecordId: REC_A } });
    // A row that names both its key and digest is bound for the resolver
    // (agentCodeBindingFromFields), even when the registry record is not.
    addAgent(w, E, {
      rowExtra: { codeKey: `agents/${E}/agent.py`, codeSha256: "ab" },
    });
    addAgent(w, F, {
      rowExtra: { codeKey: `agents/${F}/agent.py`, codeSha256: "AB" },
    });

    const r = await runBind(opts(w));

    expect(w.events).toEqual([]);
    expect(r.summary.candidates).toBe(0);
  });

  // CIT-750 (#956): a record is bound only when it names BOTH its code key and
  // its digest. A row with one of them, or an empty one, is unbound for the
  // resolver (it serves a placeholder), so the script selects it.
  it.each([
    ["only a code key", { codeKey: "agents/x/agent.py" }],
    ["only a digest", { codeSha256: "ab" }],
    ["an empty key and a digest", { codeKey: "", codeSha256: "ab" }],
    [
      "a key and an empty digest",
      { codeKey: "agents/x/agent.py", codeSha256: "" },
    ],
    [
      "a key and a null digest",
      { codeKey: "agents/x/agent.py", codeSha256: null },
    ],
    ["a non-string key", { codeKey: 7, codeSha256: "ab" }],
  ])("selects and binds a row with %s", async (_label, rowExtra) => {
    const w = newWorld();
    put(w, "agents/agent.py", "print('a')");
    addAgent(w, REC_A, { rowExtra });

    const r = await runBind(opts(w));

    expect(r.summary.candidates).toBe(1);
    expect(r.summary.bound).toBe(1);
    expect(boundMeta(w, REC_A)).toMatchObject({
      codeKey: `agents/${REC_A}/agent.py`,
      codeSha256: sha("print('a')"),
    });
  });

  it.each([
    ["only a code key", { codeKey: "agents/x/y.py" }],
    ["only a digest", { codeSha256: "ab" }],
  ])(
    "does not skip a record whose registry metadata has %s",
    async (_label, meta) => {
      const w = newWorld();
      put(w, "agents/agent.py", "print('a')");
      addAgent(w, REC_A, { meta });

      const r = await runBind(opts(w));

      expect(r.summary.bound).toBe(1);
      expect(boundMeta(w, REC_A)).toMatchObject({
        codeKey: `agents/${REC_A}/agent.py`,
        codeSha256: sha("print('a')"),
      });
    },
  );

  it("selects exactly the rows the resolver reads as unbound", async () => {
    const shapes: Array<Record<string, unknown>> = [
      {},
      { codeKey: "k" },
      { codeSha256: "d" },
      { codeKey: "k", codeSha256: "d" },
      { codeKey: "", codeSha256: "d" },
      { codeKey: "k", codeSha256: "" },
      { codeKey: null, codeSha256: null },
    ];
    for (const shape of shapes) {
      const w = newWorld();
      put(w, "agents/agent.py", "x");
      addAgent(w, REC_A, { rowExtra: shape });
      const r = await runBind(opts(w, { apply: false }));
      expect(r.summary.candidates).toBe(
        agentCodeBindingFromFields(shape) === undefined ? 1 : 0,
      );
    }
  });

  it("does not select a row whose id is the target of a pointer row", async () => {
    const w = newWorld();
    put(w, "agents/agent.py", "x");
    addAgent(w, REC_A);
    addAgent(w, REC_B, { rowExtra: { _canonicalRecordId: REC_A } });
    const r = await runBind(opts(w));
    expect(r.summary.candidates).toBe(0);
  });

  it("skips a record whose registry organisation differs from --org", async () => {
    const w = newWorld();
    addAgent(w, REC_A, { meta: { orgId: OTHER_ORG } });
    put(w, "agents/agent.py", "x");
    const r = await runBind(opts(w));
    expect(w.events).toEqual([]);
    expect(r.summary.skipped).toBe(1);
    expect(lastRecords()[0].reason).toBe("registry-organisation-mismatch");
  });

  it("skips a record the registry does not call an agent", async () => {
    const w = newWorld();
    addAgent(w, REC_A, { meta: { citadelKind: "app" } });
    put(w, "agents/agent.py", "x");
    await runBind(opts(w));
    expect(w.events).toEqual([]);
  });

  it.each(["REJECTED", "DEPRECATED"])("skips a %s record", async (status) => {
    const w = newWorld();
    addAgent(w, REC_A, { status });
    put(w, "agents/agent.py", "x");
    const r = await runBind(opts(w));
    expect(w.events).toEqual([]);
    expect(r.summary.skipped).toBe(1);
  });

  it("skips a record the registry already holds bound, whatever its row says", async () => {
    const w = newWorld();
    addAgent(w, REC_A, {
      meta: { codeKey: "agents/x/y.py", codeSha256: "ab" },
    });
    put(w, "agents/agent.py", "x");
    const r = await runBind(opts(w));
    expect(w.events).toEqual([]);
    expect(r.summary.skipped).toBe(1);
    expect(lastRecords()[0].reason).toBe("already-bound-in-registry");
  });

  it("skips a record whose registry read fails, and carries on with the others", async () => {
    const w = newWorld();
    addAgent(w, REC_A);
    addAgent(w, REC_B);
    w.failGetFor.add(REC_A);
    put(w, "agents/agent.py", "x");
    const r = await runBind(opts(w));
    expect(boundMeta(w, REC_B).codeKey).toBe(`agents/${REC_B}/agent.py`);
    expect(r.summary.skipped).toBe(1);
    expect(r.summary.bound).toBe(1);
  });

  it("skips a record whose row names another registry record id", async () => {
    const w = newWorld();
    addAgent(w, REC_A, { rowExtra: { registryRecordId: REC_B } });
    put(w, "agents/agent.py", "x");
    await runBind(opts(w));
    expect(w.events).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Existing target
// ---------------------------------------------------------------------------

describe("existing target object", () => {
  it("skips the record and touches nothing when the target holds other bytes", async () => {
    const w = newWorld();
    addAgent(w, REC_A, { status: "APPROVED" });
    put(w, "agents/agent.py", "flat");
    put(w, `agents/${REC_A}/agent.py`, "different");

    const r = await runBind(opts(w));

    expect(w.events).toEqual([]);
    expect(w.registry.get(REC_A)!.status).toBe("APPROVED");
    expect(w.objects.get(`agents/${REC_A}/agent.py`)!.toString()).toBe(
      "different",
    );
    expect(r.summary.skipped).toBe(1);
    expect(lastRecords()[0].reason).toBe("target-exists-with-other-bytes");
    expect(r.exitCode).toBe(1);
  });

  it("skips only the copy when the target holds the same bytes, then stamps", async () => {
    const w = newWorld();
    addAgent(w, REC_A);
    put(w, "agents/agent.py", "flat");
    put(w, `agents/${REC_A}/agent.py`, "flat");

    await runBind(opts(w));

    expect(w.events).toEqual([`stamp:${REC_A}`]);
    expect(boundMeta(w, REC_A).codeSha256).toBe(sha("flat"));
  });
});

// ---------------------------------------------------------------------------
// Re-run and failure
// ---------------------------------------------------------------------------

describe("re-run safety", () => {
  it("a second run changes nothing", async () => {
    const w = newWorld();
    addAgent(w, REC_A, { status: "APPROVED" });
    addAgent(w, REC_B);
    put(w, "agents/agent.py", "x");
    await runBind(opts(w));
    const after = JSON.stringify([...w.registry.entries()]);
    w.events.length = 0;

    const r2 = await runBind(opts(w));

    expect(w.events).toEqual([]);
    expect(JSON.stringify([...w.registry.entries()])).toBe(after);
    expect(r2.summary.bound).toBe(0);
    expect(r2.exitCode).toBe(0);
  });

  it("a registry failure midway leaves the ledger consistent and a re-run completes", async () => {
    const w = newWorld();
    addAgent(w, REC_A);
    addAgent(w, REC_B, { status: "APPROVED" });
    addAgent(w, REC_C);
    put(w, "agents/agent.py", "x");
    w.failStampFor.add(REC_B);

    const r1 = await runBind(opts(w));

    expect(r1.exitCode).toBe(1);
    const recs = lastRecords() as {
      recordId: string;
      action: string;
      steps: string[];
    }[];
    const a = recs.find((x) => x.recordId === REC_A)!;
    const b = recs.find((x) => x.recordId === REC_B)!;
    expect(a.action).toBe("bound");
    expect(b.action).toBe("failed");
    expect(b.steps).toEqual(expect.arrayContaining(["demoted", "copied"]));
    expect(b.steps).not.toContain("stamped");
    expect(recs.find((x) => x.recordId === REC_C)).toBeUndefined();
    expect(w.registry.get(REC_B)!.status).toBe("DRAFT");

    const r2 = await runBind(opts(w));

    expect(r2.exitCode).toBe(0);
    for (const id of [REC_A, REC_B, REC_C]) {
      expect(boundMeta(w, id).codeKey).toBe(`agents/${id}/agent.py`);
    }
    const l = ledger();
    expect(l.runs).toHaveLength(2);
  });

  it("appends a run to an existing ledger instead of replacing it", async () => {
    const w = newWorld();
    addAgent(w, REC_A);
    put(w, "agents/agent.py", "x");
    await runBind(opts(w, { apply: false }));
    await runBind(opts(w));
    const l = ledger();
    expect(l.runs.map((x) => x.mode)).toEqual(["dry-run", "apply"]);
  });

  it("refuses an existing ledger file it cannot parse", async () => {
    const w = newWorld();
    addAgent(w, REC_A);
    put(w, "agents/agent.py", "x");
    fs.writeFileSync(path.join(tmp, "ledger.json"), "not json");
    await expect(runBind(opts(w))).rejects.toThrow(/ledger/i);
    expect(w.events).toEqual([]);
  });

  it("writes the ledger with owner-only permissions", async () => {
    const w = newWorld();
    addAgent(w, REC_A);
    put(w, "agents/agent.py", "x");
    await runBind(opts(w));
    expect(fs.statSync(path.join(tmp, "ledger.json")).mode & 0o777).toBe(0o600);
  });
});

// ---------------------------------------------------------------------------
// Console output
// ---------------------------------------------------------------------------

describe("console output", () => {
  it("shows counts only: no record id, file name, digest or bucket", async () => {
    const w = newWorld();
    addAgent(w, REC_A, { filename: "secret_name.py", status: "APPROVED" });
    put(w, "agents/secret_name.py", "payload-bytes");
    const info = jest
      .spyOn(console, "info")
      .mockImplementation(() => undefined);
    await runBind(opts(w));
    const out = [
      ...(console.log as jest.Mock).mock.calls,
      ...(console.error as jest.Mock).mock.calls,
      ...info.mock.calls,
    ]
      .flat()
      .join("\n");
    expect(out).not.toContain(REC_A);
    expect(out).not.toContain("secret_name");
    expect(out).not.toContain("payload-bytes");
    expect(out).not.toContain(sha("payload-bytes"));
    expect(out).not.toContain(BUCKET);
  });
});

describe("a failed table scan", () => {
  const ACCOUNT = "123456789012";
  const ARN = `arn:aws:sts::${ACCOUNT}:assumed-role/x`;
  const sdkError = () =>
    Object.assign(
      new Error(
        `User: ${ARN} is not authorized to perform: dynamodb:Scan on resource: arn:aws:dynamodb:eu-west-1:${ACCOUNT}:table/${TABLE}`,
      ),
      { name: "AccessDeniedException" },
    );
  const failingOpts = (w: World, over: Partial<RunBindOptions> = {}) =>
    opts(w, {
      doc: {
        send: async () => {
          throw sdkError();
        },
      } as never,
      ...over,
    });
  const consoleText = () =>
    [
      ...(console.log as jest.Mock).mock.calls,
      ...(console.error as jest.Mock).mock.calls,
    ]
      .flat()
      .join("\n");

  it("throws a generic message that names neither the account id nor the ARN", async () => {
    const w = newWorld();
    const err = await runBind(failingOpts(w)).catch((e) => e as Error);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toContain("table scan failed");
    expect((err as Error).message).not.toContain(ACCOUNT);
    expect((err as Error).message).not.toContain("arn:");
  });

  it("records the failure in the ledger run and nothing on the console", async () => {
    const w = newWorld();
    await runBind(failingOpts(w)).catch(() => undefined);
    const l = ledger() as { runs: { fatal?: string; records: unknown[] }[] };
    expect(l.runs).toHaveLength(1);
    expect(l.runs[0].fatal).toContain("AccessDeniedException");
    expect(l.runs[0].records).toEqual([]);
    expect(consoleText()).not.toContain(ACCOUNT);
    expect(consoleText()).not.toContain("arn:");
  });

  it("gives the same generic message in a dry run without a ledger", async () => {
    const w = newWorld();
    const err = await runBind(
      failingOpts(w, { apply: false, ledgerPath: undefined }),
    ).catch((e) => e as Error);
    expect((err as Error).message).toContain("table scan failed");
    expect((err as Error).message).not.toContain(ACCOUNT);
  });

  it("is not echoed by the entrypoint's fatal handler", async () => {
    const w = newWorld();
    const err = await runBind(failingOpts(w)).catch((e) => e);
    expect(reportFatal(err)).toBe(1);
    expect(consoleText()).toContain("Fatal");
    expect(consoleText()).not.toContain(ACCOUNT);
    expect(consoleText()).not.toContain("arn:");
  });

  it("prints only the error name for an unexpected error", () => {
    expect(reportFatal(sdkError())).toBe(1);
    expect(consoleText()).toContain("AccessDeniedException");
    expect(consoleText()).not.toContain(ACCOUNT);
    expect(consoleText()).not.toContain("arn:");
  });

  it("still prints the message of an argument error", () => {
    let caught: unknown;
    try {
      parseArgs(["--org", ORG]);
    } catch (e) {
      caught = e;
    }
    expect(reportFatal(caught)).toBe(1);
    expect(consoleText()).toContain("--environment is required");
  });
});

// ---------------------------------------------------------------------------
// Entrypoint smoke: runs the real CLI; stops before any client is built
// ---------------------------------------------------------------------------

describe("entrypoint", () => {
  const BACKEND_ROOT = path.resolve(__dirname, "..", "..");
  const env = () => {
    const e = { ...process.env };
    delete e.REGISTRY_ID;
    delete e.AGENT_BUCKET_NAME;
    delete e.AWS_REGION;
    delete e.AWS_DEFAULT_REGION;
    return e;
  };

  it("`npm run agents:bind-flat-code` exits non-zero with a usage error when --environment is missing", () => {
    const r = spawnSync("npm", ["run", "agents:bind-flat-code"], {
      cwd: BACKEND_ROOT,
      env: env(),
      encoding: "utf8",
      timeout: 90000,
    });
    expect(r.status).not.toBe(0);
    expect(r.status).not.toBeNull();
    const out = `${r.stdout}${r.stderr}`;
    expect(out).toContain("--environment is required");
    expect(out).not.toContain("Cannot find");
    expect(out).not.toContain("ERR_");
  });

  it("refuses a production environment before any client is built", () => {
    const r = spawnSync(
      "npm",
      [
        "run",
        "agents:bind-flat-code",
        "--",
        "--environment",
        "prod",
        "--org",
        ORG,
        "--region",
        "eu-west-1",
        "--registry-id",
        "r",
        "--bucket",
        "b",
      ],
      { cwd: BACKEND_ROOT, env: env(), encoding: "utf8", timeout: 90000 },
    );
    expect(r.status).not.toBe(0);
    expect(`${r.stdout}${r.stderr}`).toMatch(/production/i);
  });
});
