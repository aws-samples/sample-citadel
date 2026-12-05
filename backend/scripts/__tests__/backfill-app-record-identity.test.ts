/**
 * Tests for backfill-app-record-identity.ts: the owner-run backfill that
 * stamps top-level `orgId` / `createdBy` on pre-existing app registry
 * records so the strict reconciler (reconcile-apps-meta.ts) can mirror them.
 *
 * Rules covered (one or more tests each):
 *   - candidates: top-level citadelKind "app" with NEITHER top-level orgId
 *     nor createdBy; both present => skip; one present => refuse;
 *     top-level differs from manifest => refuse
 *   - refuse (no write, id + reason only): any top-level import marker
 *     (origin / invocation / governanceAttestation); manifest orgId or
 *     createdBy missing; AppsTable #META row missing; #META orgId/createdBy
 *     differ from the manifest's
 *   - stamp: top-level orgId + createdBy, every other descriptor field
 *     preserved byte-for-byte; re-read and compare right before each write
 *   - planned set printed before any write; summary counts; exit code 1 on
 *     refused/errors; idempotent; dry-run default writes nothing
 *
 * No AWS call is made: RegistryService, the sequential reader and the
 * DynamoDB document client are all faked.
 */
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import {
  DynamoDBDocumentClient,
  GetCommand,
  ScanCommand,
} from "@aws-sdk/lib-dynamodb";
import { mockClient } from "aws-sdk-client-mock";
import type { OrgDirectory } from "../../src/utils/org-identity";

const mockGetResource = jest.fn();
const mockUpdateResource = jest.fn();
const mockSubmitForApproval = jest.fn();
const mockUpdateResourceStatus = jest.fn();
jest.mock("../../src/services/registry-service", () => ({
  RegistryService: jest.fn().mockImplementation(() => ({
    getResource: (...args: unknown[]) => mockGetResource(...args),
    updateResource: (...args: unknown[]) => mockUpdateResource(...args),
    submitForApproval: (...args: unknown[]) => mockSubmitForApproval(...args),
    updateResourceStatus: (...args: unknown[]) =>
      mockUpdateResourceStatus(...args),
  })),
}));

const mockReadRegistry = jest.fn();
jest.mock("../lib/registry-sequential-reader", () => ({
  readRegistrySequentially: (...args: unknown[]) => mockReadRegistry(...args),
}));

import {
  exitCodeForSummary,
  parseArgs,
  planAppRecord,
  runBackfillAppRecordIdentity,
  runRestoreFromEvidence,
} from "../backfill-app-record-identity";

const dynamoMock = mockClient(DynamoDBDocumentClient);

// ---------------------------------------------------------------------------
// Fixtures and fakes
// ---------------------------------------------------------------------------

const ORG = "org-acme-7731";
const USER = "user-sub-4f9a2c";

type Json = Record<string, unknown>;

interface FakeRecord {
  recordId: string;
  name: string;
  status: string;
  customDescriptorContent: string;
}

/** Registry app descriptor as written BEFORE eaa3d12c (no top-level ids). */
function appDescriptor(over: Json = {}, manifestOver: Json = {}): Json {
  return {
    citadelKind: "app",
    appId: "app-1",
    sourceProjectId: "proj-9",
    categories: ["ops"],
    icon: "box",
    state: { phase: "x" },
    customFutureField: { keep: ["me", 1, null] },
    manifest: {
      status: "DRAFT",
      version: 3,
      orgId: ORG,
      createdBy: USER,
      workflowIds: ["wf-1"],
      routingConfig: '{"mode":"x"}',
      access: { owner: USER },
      ...manifestOver,
    },
    ...over,
  };
}

function rec(id: string, descriptor: Json, status = "DRAFT"): FakeRecord {
  return {
    recordId: id,
    name: `name-${id}`,
    status,
    customDescriptorContent: JSON.stringify(descriptor),
  };
}

function metaRow(id: string, over: Json = {}): Json {
  return {
    appId: id,
    sortId: "METADATA",
    orgId: ORG,
    createdBy: USER,
    ...over,
  };
}

let registry: Map<string, FakeRecord>;
let metas: Map<string, Json>;
let events: string[];
let logLines: string[];
let errLines: string[];
/** Status the fake registry reports after an update (default: unchanged). */
let statusAfterUpdate: string | undefined;
/** When true the fake registry approves on submit (auto-approval). */
let autoApprove: boolean;
let decideReasons: string[];
let scratchDir: string;

function seed(records: FakeRecord[], metaRows?: Json[]): void {
  registry = new Map(records.map((r) => [r.recordId, { ...r }]));
  metas = new Map(
    (metaRows ?? records.map((r) => metaRow(r.recordId))).map((m) => [
      String(m.appId),
      m,
    ]),
  );
}

function parsed(id: string): Json {
  return JSON.parse(registry.get(id)!.customDescriptorContent) as Json;
}

const OPTS = {
  registryId: "reg-1",
  appsTable: "apps-table",
  region: "us-west-2",
  delayMs: 0,
  sleepFn: async () => {},
};

beforeEach(() => {
  jest.restoreAllMocks();
  mockGetResource.mockReset();
  mockUpdateResource.mockReset();
  mockSubmitForApproval.mockReset();
  mockUpdateResourceStatus.mockReset();
  mockReadRegistry.mockReset();
  dynamoMock.reset();
  events = [];
  logLines = [];
  errLines = [];
  statusAfterUpdate = undefined;
  autoApprove = false;
  decideReasons = [];
  scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), "identity-backfill-"));
  registry = new Map();
  metas = new Map();

  jest.spyOn(console, "log").mockImplementation((...a: unknown[]) => {
    const line = a.map(String).join(" ");
    logLines.push(line);
    events.push(`log:${line}`);
  });
  jest.spyOn(console, "warn").mockImplementation((...a: unknown[]) => {
    const line = a.map(String).join(" ");
    logLines.push(line);
    events.push(`log:${line}`);
  });
  jest.spyOn(console, "error").mockImplementation((...a: unknown[]) => {
    const line = a.map(String).join(" ");
    errLines.push(line);
    events.push(`log:${line}`);
  });

  mockReadRegistry.mockImplementation(async () => ({
    agents: [...registry.values()].map((r) => ({ ...r })),
    tools: [],
    errors: 0,
  }));
  mockGetResource.mockImplementation(async (_t: string, id: string) => {
    events.push(`get:${id}`);
    const r = registry.get(id);
    return r ? { ...r } : null;
  });
  mockUpdateResource.mockImplementation(
    async (_t: string, id: string, input: { customMetadata?: string }) => {
      events.push(`update:${id}`);
      const r = registry.get(id)!;
      const before = r.status;
      if (input.customMetadata !== undefined) {
        r.customDescriptorContent = input.customMetadata;
      }
      if (statusAfterUpdate !== undefined) r.status = statusAfterUpdate;
      return { ...r, status: statusAfterUpdate ?? before };
    },
  );
  // Registry approval fakes: submit moves a DRAFT record to PENDING_APPROVAL
  // (or straight to APPROVED when auto-approval is on); decide sets the status.
  mockSubmitForApproval.mockImplementation(async (id: string) => {
    events.push(`submit:${id}`);
    const r = registry.get(id)!;
    r.status = autoApprove ? "APPROVED" : "PENDING_APPROVAL";
    return { ...r };
  });
  mockUpdateResourceStatus.mockImplementation(
    async (_t: string, id: string, status: string, reason?: string) => {
      events.push(`decide:${id}`);
      decideReasons.push(String(reason));
      const r = registry.get(id)!;
      r.status = status;
      return { recordId: id, name: "", status };
    },
  );
  dynamoMock.on(GetCommand).callsFake((input: { Key: { appId: string } }) => {
    events.push(`meta:${input.Key.appId}`);
    return { Item: metas.get(input.Key.appId) };
  });
});

afterEach(() => {
  fs.rmSync(scratchDir, { recursive: true, force: true });
});

const allOutput = (): string => [...logLines, ...errLines].join("\n");

// ---------------------------------------------------------------------------
// parseArgs
// ---------------------------------------------------------------------------

describe("parseArgs", () => {
  beforeEach(() => {
    jest.spyOn(process, "exit").mockImplementation(((code?: number) => {
      throw new Error(`exit:${code}`);
    }) as never);
  });

  it("defaults to dry-run", () => {
    const a = parseArgs(["--registry-id", "r", "--apps-table", "t"]);
    expect(a).toMatchObject({
      registryId: "r",
      appsTable: "t",
      dryRun: true,
    });
  });

  it("--apply switches off dry-run", () => {
    expect(
      parseArgs(["--registry-id", "r", "--apps-table", "t", "--apply"]).dryRun,
    ).toBe(false);
  });

  it("a later --dry-run wins over an earlier --apply", () => {
    expect(
      parseArgs([
        "--registry-id",
        "r",
        "--apps-table",
        "t",
        "--apply",
        "--dry-run",
      ]).dryRun,
    ).toBe(true);
  });

  it("reads --delay-ms", () => {
    expect(
      parseArgs(["--registry-id", "r", "--apps-table", "t", "--delay-ms", "5"])
        .delayMs,
    ).toBe(5);
  });

  it("exits 1 when --registry-id is missing", () => {
    expect(() => parseArgs(["--apps-table", "t"])).toThrow("exit:1");
  });

  it("usage text says only DRAFT apps are stamped and non-DRAFT apps are left untouched", () => {
    expect(() => parseArgs(["--apps-table", "t"])).toThrow("exit:1");
    const usage = errLines.join("\n");
    expect(usage).toContain("Usage:");
    expect(usage).toMatch(/non-DRAFT apps are left untouched/);
  });

  it("exits 1 when --apps-table is missing", () => {
    expect(() => parseArgs(["--registry-id", "r"])).toThrow("exit:1");
  });

  it("exits 1 on an unknown flag", () => {
    expect(() =>
      parseArgs(["--registry-id", "r", "--apps-table", "t", "--force"]),
    ).toThrow("exit:1");
  });

  it("exits 1 on a non-numeric --delay-ms", () => {
    expect(() =>
      parseArgs([
        "--registry-id",
        "r",
        "--apps-table",
        "t",
        "--delay-ms",
        "abc",
      ]),
    ).toThrow("exit:1");
  });
});

// ---------------------------------------------------------------------------
// planAppRecord (pure decision logic)
// ---------------------------------------------------------------------------

describe("planAppRecord", () => {
  const plan = (d: Json, meta: Json | null = metaRow("app-1")) =>
    planAppRecord(rec("app-1", d), meta);

  it("stamps a candidate whose manifest and #META agree", () => {
    expect(plan(appDescriptor())).toEqual({
      action: "stamp",
      orgId: ORG,
      createdBy: USER,
    });
  });

  it.each([["agent"], ["tool"]])(
    "skips a record whose citadelKind is %s",
    (kind) => {
      expect(plan(appDescriptor({ citadelKind: kind }))).toEqual({
        action: "skip-non-app",
      });
    },
  );

  it("skips a record with no explicit citadelKind even when it looks like an app", () => {
    const d = appDescriptor();
    delete d.citadelKind;
    expect(plan(d)).toEqual({ action: "skip-non-app" });
  });

  it("skips a record with unparseable descriptor content", () => {
    const r = rec("app-1", appDescriptor());
    r.customDescriptorContent = "{not json";
    expect(planAppRecord(r, metaRow("app-1"))).toEqual({
      action: "skip-non-app",
    });
  });

  it("skips (no write needed) when both top-level fields are present and match the manifest", () => {
    expect(plan(appDescriptor({ orgId: ORG, createdBy: USER }))).toEqual({
      action: "skip-already-stamped",
    });
  });

  it("skips a stamped record without consulting #META", () => {
    expect(plan(appDescriptor({ orgId: ORG, createdBy: USER }), null)).toEqual({
      action: "skip-already-stamped",
    });
  });

  it("refuses when top-level orgId differs from the manifest", () => {
    expect(
      plan(appDescriptor({ orgId: "other-org", createdBy: USER })),
    ).toMatchObject({
      action: "refuse",
      reason: "top-level-differs-from-manifest",
    });
  });

  it("refuses when top-level createdBy differs from the manifest", () => {
    expect(
      plan(appDescriptor({ orgId: ORG, createdBy: "someone-else" })),
    ).toMatchObject({
      action: "refuse",
      reason: "top-level-differs-from-manifest",
    });
  });

  it.each([["origin"], ["invocation"], ["governanceAttestation"]])(
    "refuses a candidate carrying the top-level import marker %s",
    (marker) => {
      expect(plan(appDescriptor({ [marker]: { any: "thing" } }))).toEqual({
        action: "refuse",
        reason: "import-marker-present",
      });
    },
  );

  it("treats a null-valued import marker as present", () => {
    expect(plan(appDescriptor({ origin: null }))).toEqual({
      action: "refuse",
      reason: "import-marker-present",
    });
  });

  it("refuses when manifest.orgId is missing", () => {
    const d = appDescriptor();
    delete (d.manifest as Json).orgId;
    expect(plan(d)).toEqual({
      action: "refuse",
      reason: "manifest-identity-missing",
    });
  });

  it("refuses when manifest.createdBy is missing", () => {
    const d = appDescriptor();
    delete (d.manifest as Json).createdBy;
    expect(plan(d)).toEqual({
      action: "refuse",
      reason: "manifest-identity-missing",
    });
  });

  it.each([[""], [42], [null]])(
    "refuses when manifest.orgId is not a non-empty string (%p)",
    (bad) => {
      expect(plan(appDescriptor({}, { orgId: bad }))).toEqual({
        action: "refuse",
        reason: "manifest-identity-missing",
      });
    },
  );

  it("refuses when the descriptor has no manifest", () => {
    const d = appDescriptor();
    delete d.manifest;
    expect(plan(d)).toEqual({
      action: "refuse",
      reason: "manifest-identity-missing",
    });
  });

  it("refuses when the #META row is missing", () => {
    expect(plan(appDescriptor(), null)).toEqual({
      action: "refuse",
      reason: "meta-row-missing",
    });
  });

  it("refuses when #META orgId differs from the manifest", () => {
    expect(
      plan(appDescriptor(), metaRow("app-1", { orgId: "x" })),
    ).toMatchObject({
      action: "refuse",
      reason: "meta-differs-from-manifest",
    });
  });

  it("refuses when #META createdBy differs from the manifest", () => {
    expect(
      plan(appDescriptor(), metaRow("app-1", { createdBy: "x" })),
    ).toMatchObject({ action: "refuse", reason: "meta-differs-from-manifest" });
  });

  it("refuses when #META lacks orgId", () => {
    const m = metaRow("app-1");
    delete m.orgId;
    expect(plan(appDescriptor(), m)).toMatchObject({
      action: "refuse",
      reason: "meta-differs-from-manifest",
    });
  });

  it.each([["APPROVED"], ["PENDING_APPROVAL"], ["REJECTED"], ["DEPRECATED"]])(
    "refuses a %s app with non-draft-status and carries the status",
    (status) => {
      expect(
        planAppRecord(rec("app-1", appDescriptor(), status), metaRow("app-1")),
      ).toEqual({
        action: "refuse",
        reason: "non-draft-status",
        status,
      });
    },
  );

  it("refuses a record with no status as non-draft-status (UNKNOWN)", () => {
    const r = rec("app-1", appDescriptor());
    delete (r as Partial<FakeRecord>).status;
    expect(planAppRecord(r, metaRow("app-1"))).toEqual({
      action: "refuse",
      reason: "non-draft-status",
      status: "UNKNOWN",
    });
  });

  it("applies the status check without consulting #META", () => {
    expect(
      planAppRecord(rec("app-1", appDescriptor(), "APPROVED"), null),
    ).toMatchObject({ reason: "non-draft-status" });
  });

  it("still skips a non-DRAFT already-stamped app and a non-DRAFT non-app", () => {
    expect(
      planAppRecord(
        rec("a", appDescriptor({ orgId: ORG, createdBy: USER }), "APPROVED"),
        null,
      ),
    ).toEqual({ action: "skip-already-stamped" });
    expect(
      planAppRecord(
        rec("a", appDescriptor({ citadelKind: "agent" }), "APPROVED"),
        null,
      ),
    ).toEqual({ action: "skip-non-app" });
  });

  it("keeps the specific refusal for a non-DRAFT app that also has an import marker", () => {
    expect(
      planAppRecord(
        rec("a", appDescriptor({ origin: { x: 1 } }), "APPROVED"),
        metaRow("a"),
      ),
    ).toEqual({ action: "refuse", reason: "import-marker-present" });
  });

  it("checks import markers before manifest and #META", () => {
    const d = appDescriptor({ origin: { ownership: "external" } });
    delete (d.manifest as Json).orgId;
    expect(plan(d, null)).toEqual({
      action: "refuse",
      reason: "import-marker-present",
    });
  });
});

// ---------------------------------------------------------------------------
// exitCodeForSummary
// ---------------------------------------------------------------------------

describe("exitCodeForSummary", () => {
  it("is 0 for a clean run", () => {
    expect(exitCodeForSummary({ refused: 0, errors: 0 })).toBe(0);
  });
  it("is 1 when any record was refused", () => {
    expect(exitCodeForSummary({ refused: 1, errors: 0 })).toBe(1);
  });
  it("is 1 when any error was counted", () => {
    expect(exitCodeForSummary({ refused: 0, errors: 1 })).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// runBackfillAppRecordIdentity
// ---------------------------------------------------------------------------

describe("runBackfillAppRecordIdentity", () => {
  it("dry-run writes nothing and still reports the planned set", async () => {
    seed([rec("app-1", appDescriptor())]);

    const s = await runBackfillAppRecordIdentity({ ...OPTS, dryRun: true });

    expect(mockUpdateResource).not.toHaveBeenCalled();
    expect(s).toMatchObject({ planned: 1, stamped: 0, errors: 0, refused: 0 });
    expect(allOutput()).toContain("app-1");
  });

  it("requires a region", async () => {
    seed([]);
    const saved = process.env.AWS_REGION;
    delete process.env.AWS_REGION;
    try {
      await expect(
        runBackfillAppRecordIdentity({
          ...OPTS,
          region: undefined,
          dryRun: true,
        }),
      ).rejects.toThrow(/Region required/);
    } finally {
      if (saved !== undefined) process.env.AWS_REGION = saved;
    }
  });

  it("apply stamps top-level orgId and createdBy", async () => {
    seed([rec("app-1", appDescriptor())]);

    const s = await runBackfillAppRecordIdentity({ ...OPTS, dryRun: false });

    expect(s).toMatchObject({ planned: 1, stamped: 1, errors: 0, refused: 0 });
    expect(parsed("app-1")).toMatchObject({ orgId: ORG, createdBy: USER });
  });

  it("apply preserves every other descriptor field exactly", async () => {
    const original = appDescriptor();
    seed([rec("app-1", original)]);

    await runBackfillAppRecordIdentity({ ...OPTS, dryRun: false });

    expect(parsed("app-1")).toEqual({
      ...original,
      orgId: ORG,
      createdBy: USER,
    });
  });

  it("apply passes only customMetadata to updateResource (name and description untouched)", async () => {
    seed([rec("app-1", appDescriptor())]);

    await runBackfillAppRecordIdentity({ ...OPTS, dryRun: false });

    const [type, id, input] = mockUpdateResource.mock.calls[0];
    expect(type).toBe("agent");
    expect(id).toBe("app-1");
    expect(Object.keys(input)).toEqual(["customMetadata"]);
  });

  it("considers records returned in the reader's tools bucket too", async () => {
    seed([rec("app-1", appDescriptor())]);
    mockReadRegistry.mockImplementation(async () => ({
      agents: [],
      tools: [...registry.values()].map((r) => ({ ...r })),
      errors: 0,
    }));

    const s = await runBackfillAppRecordIdentity({ ...OPTS, dryRun: false });

    expect(s.stamped).toBe(1);
  });

  it("skips agent and tool kinds and counts them as non-app", async () => {
    seed([
      rec("ag-1", appDescriptor({ citadelKind: "agent" })),
      rec("tl-1", appDescriptor({ citadelKind: "tool" })),
    ]);

    const s = await runBackfillAppRecordIdentity({ ...OPTS, dryRun: false });

    expect(mockUpdateResource).not.toHaveBeenCalled();
    expect(s).toMatchObject({ scanned: 2, skippedNonApp: 2, planned: 0 });
  });

  it("skips an already-stamped app, reads no #META row for it, and counts it", async () => {
    seed([rec("app-1", appDescriptor({ orgId: ORG, createdBy: USER }))]);

    const s = await runBackfillAppRecordIdentity({ ...OPTS, dryRun: false });

    expect(mockUpdateResource).not.toHaveBeenCalled();
    expect(events.filter((e) => e.startsWith("meta:"))).toEqual([]);
    expect(s).toMatchObject({ skippedAlreadyStamped: 1, refused: 0 });
  });

  it.each([
    [
      "only top-level orgId, differing from the manifest",
      { orgId: "other" },
      "top-level-differs-from-manifest",
    ],
    [
      "top-level orgId differing from manifest",
      { orgId: "other", createdBy: USER },
      "top-level-differs-from-manifest",
    ],
    [
      "origin marker",
      { origin: { ownership: "external" } },
      "import-marker-present",
    ],
    [
      "invocation marker",
      { invocation: { protocol: "http" } },
      "import-marker-present",
    ],
    [
      "governanceAttestation marker",
      { governanceAttestation: { by: "x" } },
      "import-marker-present",
    ],
  ])("refuses without writing: %s", async (_label, over, reason) => {
    seed([rec("app-1", appDescriptor(over as Json))]);

    const s = await runBackfillAppRecordIdentity({ ...OPTS, dryRun: false });

    expect(mockUpdateResource).not.toHaveBeenCalled();
    expect(s).toMatchObject({ refused: 1, stamped: 0, planned: 0 });
    expect(s.refusedByReason[reason]).toBe(1);
    expect(errLines.join("\n")).toContain(`appId=app-1`);
    expect(errLines.join("\n")).toContain(reason);
  });

  it("refuses without writing when manifest.orgId is missing", async () => {
    const d = appDescriptor();
    delete (d.manifest as Json).orgId;
    seed([rec("app-1", d)]);

    const s = await runBackfillAppRecordIdentity({ ...OPTS, dryRun: false });

    expect(mockUpdateResource).not.toHaveBeenCalled();
    expect(s.refusedByReason["manifest-identity-missing"]).toBe(1);
  });

  it("refuses without writing when manifest.createdBy is missing", async () => {
    const d = appDescriptor();
    delete (d.manifest as Json).createdBy;
    seed([rec("app-1", d)]);

    const s = await runBackfillAppRecordIdentity({ ...OPTS, dryRun: false });

    expect(mockUpdateResource).not.toHaveBeenCalled();
    expect(s.refusedByReason["manifest-identity-missing"]).toBe(1);
  });

  it("refuses without writing when the #META row is missing", async () => {
    seed([rec("app-1", appDescriptor())], []);

    const s = await runBackfillAppRecordIdentity({ ...OPTS, dryRun: false });

    expect(mockUpdateResource).not.toHaveBeenCalled();
    expect(s.refusedByReason["meta-row-missing"]).toBe(1);
  });

  it.each([["orgId"], ["createdBy"]])(
    "refuses without writing when #META %s differs from the manifest",
    async (field) => {
      seed(
        [rec("app-1", appDescriptor())],
        [metaRow("app-1", { [field]: "tampered-value-xyz" })],
      );

      const s = await runBackfillAppRecordIdentity({ ...OPTS, dryRun: false });

      expect(mockUpdateResource).not.toHaveBeenCalled();
      expect(s.refusedByReason["meta-differs-from-manifest"]).toBe(1);
    },
  );

  it("reads #META with a consistent read keyed by appId", async () => {
    seed([rec("app-1", appDescriptor())]);

    await runBackfillAppRecordIdentity({ ...OPTS, dryRun: true });

    const call = dynamoMock.commandCalls(GetCommand)[0];
    expect(call.args[0].input).toMatchObject({
      TableName: "apps-table",
      Key: { appId: "app-1" },
      ConsistentRead: true,
    });
  });

  it("refusal log lines carry the appId and reason only, never org or user values", async () => {
    const d = appDescriptor();
    delete (d.manifest as Json).createdBy;
    seed(
      [rec("app-1", d), rec("app-2", appDescriptor({ origin: { x: 1 } }))],
      [metaRow("app-1"), metaRow("app-2")],
    );

    await runBackfillAppRecordIdentity({ ...OPTS, dryRun: false });

    const refusalLines = errLines.filter((l) => l.includes("REFUSED"));
    expect(refusalLines).toHaveLength(2);
    for (const l of refusalLines) {
      expect(l).not.toContain(ORG);
      expect(l).not.toContain(USER);
    }
  });

  it("prints the full planned set (appId, orgId, createdBy) before the first write", async () => {
    seed(
      [
        rec("app-1", appDescriptor()),
        rec(
          "app-2",
          appDescriptor(
            { appId: "app-2" },
            { orgId: "org-b", createdBy: "u-b" },
          ),
        ),
      ],
      [
        metaRow("app-1"),
        metaRow("app-2", { orgId: "org-b", createdBy: "u-b" }),
      ],
    );

    await runBackfillAppRecordIdentity({ ...OPTS, dryRun: false });

    const firstWrite = events.findIndex((e) => e.startsWith("update:"));
    expect(firstWrite).toBeGreaterThan(-1);
    const before = events.slice(0, firstWrite).join("\n");
    expect(before).toMatch(
      /appId=app-1.*orgId=org-acme-7731.*createdBy=user-sub-4f9a2c/,
    );
    expect(before).toMatch(/appId=app-2.*orgId=org-b.*createdBy=u-b/);
  });

  it("prints the planned set in dry-run too", async () => {
    seed([rec("app-1", appDescriptor())]);

    await runBackfillAppRecordIdentity({ ...OPTS, dryRun: true });

    expect(allOutput()).toMatch(
      /appId=app-1.*orgId=org-acme-7731.*createdBy=user-sub-4f9a2c/,
    );
  });

  it("re-reads the registry record and #META immediately before each write", async () => {
    seed([
      rec("app-1", appDescriptor()),
      rec("app-2", appDescriptor({ appId: "app-2" })),
    ]);

    await runBackfillAppRecordIdentity({ ...OPTS, dryRun: false });

    const ops = events.filter((e) => /^(get|meta|update):/.test(e));
    // scan-phase #META reads happen first; the write phase then runs
    // get -> meta -> update per record, strictly interleaved.
    const writePhase = ops.slice(ops.indexOf("get:app-1"));
    expect(writePhase).toEqual([
      "get:app-1",
      "meta:app-1",
      "update:app-1",
      "get:app-2",
      "meta:app-2",
      "update:app-2",
    ]);
  });

  it("does not write when the registry descriptor changed after the scan", async () => {
    seed([rec("app-1", appDescriptor())]);
    mockGetResource.mockImplementationOnce(async (_t: string, id: string) => {
      const r = registry.get(id)!;
      r.customDescriptorContent = JSON.stringify(
        appDescriptor({ extra: "edited-concurrently" }),
      );
      return { ...r };
    });

    const s = await runBackfillAppRecordIdentity({ ...OPTS, dryRun: false });

    expect(mockUpdateResource).not.toHaveBeenCalled();
    expect(s).toMatchObject({ stamped: 0, refused: 1 });
    expect(s.refusedByReason["changed-since-plan"]).toBe(1);
  });

  it("does not write when the record disappeared after the scan", async () => {
    seed([rec("app-1", appDescriptor())]);
    mockGetResource.mockImplementationOnce(async () => null);

    const s = await runBackfillAppRecordIdentity({ ...OPTS, dryRun: false });

    expect(mockUpdateResource).not.toHaveBeenCalled();
    expect(s.refusedByReason["changed-since-plan"]).toBe(1);
  });

  it("does not write when #META changed after the scan", async () => {
    seed([rec("app-1", appDescriptor())]);
    let metaReads = 0;
    dynamoMock.on(GetCommand).callsFake((input: { Key: { appId: string } }) => {
      events.push(`meta:${input.Key.appId}`);
      metaReads += 1;
      return {
        Item:
          metaReads === 1
            ? metas.get(input.Key.appId)
            : metaRow(input.Key.appId, { orgId: "moved-to-other-org" }),
      };
    });

    const s = await runBackfillAppRecordIdentity({ ...OPTS, dryRun: false });

    expect(mockUpdateResource).not.toHaveBeenCalled();
    expect(s.refusedByReason["changed-since-plan"]).toBe(1);
  });

  it("does not write when #META disappeared after the scan", async () => {
    seed([rec("app-1", appDescriptor())]);
    let metaReads = 0;
    dynamoMock.on(GetCommand).callsFake((input: { Key: { appId: string } }) => {
      metaReads += 1;
      return { Item: metaReads === 1 ? metas.get(input.Key.appId) : undefined };
    });

    const s = await runBackfillAppRecordIdentity({ ...OPTS, dryRun: false });

    expect(mockUpdateResource).not.toHaveBeenCalled();
    expect(s.refusedByReason["changed-since-plan"]).toBe(1);
  });

  it("a refused record does not block other records from being stamped", async () => {
    seed([
      rec("bad", appDescriptor({ origin: { x: 1 } })),
      rec("good", appDescriptor({ appId: "good" })),
    ]);

    const s = await runBackfillAppRecordIdentity({ ...OPTS, dryRun: false });

    expect(s).toMatchObject({ refused: 1, stamped: 1 });
    expect(parsed("good")).toMatchObject({ orgId: ORG, createdBy: USER });
    expect(parsed("bad")).not.toHaveProperty("orgId");
  });

  it("an updateResource failure is counted as an error and the run continues", async () => {
    seed([
      rec("app-1", appDescriptor()),
      rec("app-2", appDescriptor({ appId: "app-2" })),
    ]);
    mockUpdateResource.mockImplementationOnce(async () => {
      throw new Error("boom");
    });

    const s = await runBackfillAppRecordIdentity({ ...OPTS, dryRun: false });

    expect(s).toMatchObject({ errors: 1, stamped: 1 });
    expect(parsed("app-2")).toMatchObject({ orgId: ORG });
    expect(exitCodeForSummary(s)).toBe(1);
  });

  it("a #META read failure during the scan is an error and nothing is written for it", async () => {
    seed([rec("app-1", appDescriptor())]);
    dynamoMock.on(GetCommand).rejects(new Error("ddb down"));

    const s = await runBackfillAppRecordIdentity({ ...OPTS, dryRun: false });

    expect(mockUpdateResource).not.toHaveBeenCalled();
    expect(s.errors).toBe(1);
  });

  it("counts registry read errors from the sequential reader", async () => {
    seed([]);
    mockReadRegistry.mockResolvedValue({ agents: [], tools: [], errors: 2 });

    const s = await runBackfillAppRecordIdentity({ ...OPTS, dryRun: true });

    expect(s.errors).toBe(2);
    expect(exitCodeForSummary(s)).toBe(1);
  });

  it("refused records in a dry-run still give a non-zero exit code", async () => {
    seed([rec("app-1", appDescriptor({ orgId: "other-org" }))]);

    const s = await runBackfillAppRecordIdentity({ ...OPTS, dryRun: true });

    expect(exitCodeForSummary(s)).toBe(1);
  });

  it("a clean apply gives exit code 0", async () => {
    seed([rec("app-1", appDescriptor())]);

    const s = await runBackfillAppRecordIdentity({ ...OPTS, dryRun: false });

    expect(exitCodeForSummary(s)).toBe(0);
  });

  it("is idempotent: a second apply makes no writes and reports the record as already stamped", async () => {
    seed([rec("app-1", appDescriptor())]);

    await runBackfillAppRecordIdentity({ ...OPTS, dryRun: false });
    const afterFirst = registry.get("app-1")!.customDescriptorContent;
    mockUpdateResource.mockClear();
    const second = await runBackfillAppRecordIdentity({
      ...OPTS,
      dryRun: false,
    });

    expect(mockUpdateResource).not.toHaveBeenCalled();
    expect(registry.get("app-1")!.customDescriptorContent).toBe(afterFirst);
    expect(second).toMatchObject({
      planned: 0,
      stamped: 0,
      skippedAlreadyStamped: 1,
      refused: 0,
      errors: 0,
    });
  });

  it("warns, with ids and statuses only, when a write moves a DRAFT record to a different registry status", async () => {
    seed([rec("app-1", appDescriptor(), "DRAFT")]);
    statusAfterUpdate = "REJECTED";

    const s = await runBackfillAppRecordIdentity({ ...OPTS, dryRun: false });

    expect(s.statusChanged).toBe(1);
    const warn = allOutput()
      .split("\n")
      .find((l) => l.includes("STATUS-CHANGED"));
    expect(warn).toContain("appId=app-1");
    expect(warn).toContain("DRAFT");
    expect(warn).toContain("REJECTED");
    expect(warn).not.toContain(ORG);
    expect(warn).not.toContain(USER);
  });

  it("shows each planned record's registry status", async () => {
    seed([rec("app-1", appDescriptor(), "DRAFT")]);

    await runBackfillAppRecordIdentity({ ...OPTS, dryRun: true });

    expect(allOutput()).toMatch(/appId=app-1.*registryStatus=DRAFT/);
  });

  it("does not warn when the status is unchanged by the write", async () => {
    seed([rec("app-1", appDescriptor(), "DRAFT")]);

    const s = await runBackfillAppRecordIdentity({ ...OPTS, dryRun: false });

    expect(s.statusChanged).toBe(0);
    expect(allOutput()).not.toContain("STATUS-CHANGED");
  });

  describe("non-DRAFT apps", () => {
    const seedMixed = () =>
      seed([
        rec("draft-app", appDescriptor({ appId: "draft-app" }), "DRAFT"),
        rec("live-app", appDescriptor({ appId: "live-app" }), "APPROVED"),
        rec(
          "wait-app",
          appDescriptor({ appId: "wait-app" }),
          "PENDING_APPROVAL",
        ),
      ]);

    it("apply never writes a non-DRAFT app and still stamps the DRAFT one", async () => {
      seedMixed();

      const s = await runBackfillAppRecordIdentity({ ...OPTS, dryRun: false });

      expect(mockUpdateResource).toHaveBeenCalledTimes(1);
      expect(mockUpdateResource.mock.calls[0][1]).toBe("draft-app");
      expect(parsed("live-app")).not.toHaveProperty("orgId");
      expect(parsed("wait-app")).not.toHaveProperty("createdBy");
      expect(s).toMatchObject({
        planned: 1,
        stamped: 1,
        refused: 2,
        statusChanged: 0,
      });
      expect(s.refusedByReason["non-draft-status"]).toBe(2);
    });

    it("does not read the registry record or #META for a non-DRAFT app", async () => {
      seed([rec("live-app", appDescriptor({ appId: "live-app" }), "APPROVED")]);

      await runBackfillAppRecordIdentity({ ...OPTS, dryRun: false });

      expect(events.filter((e) => /^(meta|get|update):/.test(e))).toEqual([]);
    });

    it("dry-run lists each refused non-DRAFT app with its status in the plan, before any write", async () => {
      seedMixed();

      const s = await runBackfillAppRecordIdentity({ ...OPTS, dryRun: true });

      expect(mockUpdateResource).not.toHaveBeenCalled();
      expect(s.refused).toBe(2);
      const out = allOutput();
      expect(out).toMatch(
        /appId=live-app.*non-draft-status.*registryStatus=APPROVED/,
      );
      expect(out).toMatch(
        /appId=wait-app.*non-draft-status.*registryStatus=PENDING_APPROVAL/,
      );
      expect(out).not.toMatch(/appId=draft-app.*non-draft-status/);
    });

    it("lists the refused non-DRAFT apps in the plan before the first write", async () => {
      seedMixed();

      await runBackfillAppRecordIdentity({ ...OPTS, dryRun: false });

      const firstWrite = events.findIndex((e) => e.startsWith("update:"));
      const before = events.slice(0, firstWrite).join("\n");
      expect(before).toMatch(
        /appId=live-app.*non-draft-status.*registryStatus=APPROVED/,
      );
    });

    it("exits non-zero because a non-DRAFT app was refused", async () => {
      seed([rec("live-app", appDescriptor({ appId: "live-app" }), "APPROVED")]);

      const s = await runBackfillAppRecordIdentity({ ...OPTS, dryRun: true });

      expect(exitCodeForSummary(s)).toBe(1);
    });

    it("the refusal line carries ids and status only, never org or user values", async () => {
      seed([rec("live-app", appDescriptor({ appId: "live-app" }), "APPROVED")]);

      await runBackfillAppRecordIdentity({ ...OPTS, dryRun: true });

      const lines = allOutput()
        .split("\n")
        .filter((l) => l.includes("non-draft-status"));
      expect(lines.length).toBeGreaterThan(0);
      for (const l of lines) {
        expect(l).not.toContain(ORG);
        expect(l).not.toContain(USER);
      }
    });

    it("refuses with changed-since-plan, without writing, when a DRAFT app left DRAFT after the scan", async () => {
      seed([rec("app-1", appDescriptor(), "DRAFT")]);
      mockGetResource.mockImplementationOnce(async (_t: string, id: string) => {
        const r = registry.get(id)!;
        r.status = "APPROVED";
        return { ...r };
      });

      const s = await runBackfillAppRecordIdentity({ ...OPTS, dryRun: false });

      expect(mockUpdateResource).not.toHaveBeenCalled();
      expect(s.refusedByReason["changed-since-plan"]).toBe(1);
    });

    it("a non-DRAFT app that is already stamped is skipped, not refused", async () => {
      seed([
        rec(
          "live-app",
          appDescriptor({ appId: "live-app", orgId: ORG, createdBy: USER }),
          "APPROVED",
        ),
      ]);

      const s = await runBackfillAppRecordIdentity({ ...OPTS, dryRun: false });

      expect(s).toMatchObject({ skippedAlreadyStamped: 1, refused: 0 });
    });
  });

  it("reports summary counts for a mixed registry", async () => {
    seed([
      rec("ok", appDescriptor({ appId: "ok" })),
      rec(
        "done",
        appDescriptor({ appId: "done", orgId: ORG, createdBy: USER }),
      ),
      rec("ref", appDescriptor({ appId: "ref", origin: { x: 1 } })),
      rec("ag", appDescriptor({ citadelKind: "agent" })),
    ]);

    const s = await runBackfillAppRecordIdentity({ ...OPTS, dryRun: false });

    expect(s).toMatchObject({
      scanned: 4,
      skippedNonApp: 1,
      skippedAlreadyStamped: 1,
      refused: 1,
      planned: 1,
      stamped: 1,
      errors: 0,
    });
    expect(allOutput()).toMatch(/scanned/i);
  });
});

// ---------------------------------------------------------------------------
// Organisation canonicalisation, partial identity, APPROVED apps (planner)
// ---------------------------------------------------------------------------

const ORG_NAMES = ["Default", "Engineering"];

/** The organisations table as the shared matcher reads it (utils/org-identity). */
function directoryOf(
  names: string[],
  deletedNames: string[] = [],
): OrgDirectory {
  return {
    live: names.map((name, i) => ({ orgId: `org-${i}-${name}`, name })),
    deletedNames,
  };
}

const ORG_DIRECTORY = directoryOf(ORG_NAMES);

/** A pre-stamping app whose manifest says `default` but #META says `Default`. */
function caseOnlyDescriptor(over: Json = {}): Json {
  return appDescriptor(over, { orgId: "default" });
}

describe("planAppRecord: organisation canonicalisation", () => {
  const plan = (
    d: Json,
    meta: Json | null,
    opts?: Parameters<typeof planAppRecord>[2],
  ) => planAppRecord(rec("app-1", d), meta, opts);

  it("treats a case-only difference between manifest and #META as equal and stamps the canonical name", () => {
    expect(
      plan(caseOnlyDescriptor(), metaRow("app-1", { orgId: "Default" }), {
        orgDirectory: ORG_DIRECTORY,
      }),
    ).toEqual({
      action: "stamp",
      orgId: "Default",
      createdBy: USER,
      normaliseManifestOrgId: "default",
    });
  });

  it("stamps without a manifest rewrite when manifest and #META already carry the canonical name", () => {
    expect(
      plan(
        appDescriptor({}, { orgId: "Default" }),
        metaRow("app-1", { orgId: "Default" }),
        { orgDirectory: ORG_DIRECTORY },
      ),
    ).toEqual({ action: "stamp", orgId: "Default", createdBy: USER });
  });

  it("stamps the canonical case when #META is the odd one out", () => {
    expect(
      plan(
        appDescriptor({}, { orgId: "Default" }),
        metaRow("app-1", { orgId: "DEFAULT" }),
        { orgDirectory: ORG_DIRECTORY },
      ),
    ).toEqual({ action: "stamp", orgId: "Default", createdBy: USER });
  });

  it("refuses an organisation that is not in the organisations table", () => {
    expect(
      plan(appDescriptor(), metaRow("app-1"), { orgDirectory: ORG_DIRECTORY }),
    ).toEqual({
      action: "refuse",
      reason: "organisation-not-found",
      detail: expect.stringMatching(/organisations table/i),
    });
  });

  it("refuses a case-only difference when no organisations table was supplied", () => {
    expect(
      plan(caseOnlyDescriptor(), metaRow("app-1", { orgId: "Default" })),
    ).toEqual({
      action: "refuse",
      reason: "organisations-table-required",
      detail: expect.stringMatching(/--organizations-table/),
    });
  });

  it("refuses when two organisation names match only ignoring case", () => {
    expect(
      plan(
        appDescriptor({}, { orgId: "DEFAULT" }),
        metaRow("app-1", { orgId: "DEFAULT" }),
        { orgDirectory: directoryOf(["Default", "default"]) },
      ),
    ).toMatchObject({ action: "refuse", reason: "organisation-ambiguous" });
  });

  it("prefers the exactly matching name when two names differ only by case", () => {
    expect(
      plan(
        appDescriptor({}, { orgId: "default" }),
        metaRow("app-1", { orgId: "default" }),
        { orgDirectory: directoryOf(["Default", "default"]) },
      ),
    ).toEqual({ action: "stamp", orgId: "default", createdBy: USER });
  });

  it("refuses a real organisation conflict and says it is more than letter case, without echoing values", () => {
    const result = plan(
      appDescriptor({}, { orgId: "default-org" }),
      metaRow("app-1", { orgId: "Default" }),
      { orgDirectory: ORG_DIRECTORY },
    );
    expect(result).toMatchObject({
      action: "refuse",
      reason: "meta-differs-from-manifest",
      detail: expect.stringMatching(/more than letter case/),
    });
    const detail = (result as { detail: string }).detail;
    expect(detail).not.toContain("default-org");
    expect(detail).not.toContain("Default");
  });

  it("only the organisation gets case-insensitive treatment: a createdBy case difference is still refused", () => {
    expect(
      plan(
        appDescriptor({}, { createdBy: "User-Sub" }),
        metaRow("app-1", { createdBy: "user-sub" }),
        { orgDirectory: directoryOf([ORG]) },
      ),
    ).toMatchObject({
      action: "refuse",
      reason: "meta-differs-from-manifest",
    });
  });
});

describe("planAppRecord: tombstone-aware organisation matching (CIT-603)", () => {
  const plan = (
    d: Json,
    meta: Json | null,
    opts?: Parameters<typeof planAppRecord>[2],
  ) => planAppRecord(rec("app-1", d), meta, opts);

  it("refuses a manifest organisation whose name belongs to a deleted organisation, even when a live one differs only by case", () => {
    const result = plan(
      appDescriptor({}, { orgId: "Acme" }),
      metaRow("app-1", { orgId: "Acme" }),
      { orgDirectory: directoryOf(["acme"], ["Acme"]) },
    );
    expect(result).toMatchObject({
      action: "refuse",
      reason: "organisation-not-found",
      detail: expect.stringMatching(/deleted organisation/),
    });
    expect((result as { detail: string }).detail).not.toContain("Acme");
  });

  it("refuses when #META carries the deleted organisation's name and the manifest the live one's", () => {
    const result = plan(
      appDescriptor({}, { orgId: "acme" }),
      metaRow("app-1", { orgId: "Acme" }),
      { orgDirectory: directoryOf(["acme"], ["Acme"]) },
    );
    expect(result).toMatchObject({
      action: "refuse",
      reason: "meta-differs-from-manifest",
      detail: expect.stringMatching(/same live organisation/),
    });
  });

  it("still resolves a mis-cased name of a live organisation when other names are deleted", () => {
    expect(
      plan(
        appDescriptor({}, { orgId: "default" }),
        metaRow("app-1", { orgId: "Default" }),
        { orgDirectory: directoryOf(ORG_NAMES, ["Gone"]) },
      ),
    ).toEqual({
      action: "stamp",
      orgId: "Default",
      createdBy: USER,
      normaliseManifestOrgId: "default",
    });
  });

  it("an exact live name wins over a tombstone for the same string", () => {
    expect(
      plan(
        appDescriptor({}, { orgId: "Default" }),
        metaRow("app-1", { orgId: "Default" }),
        { orgDirectory: directoryOf(ORG_NAMES, ["Default"]) },
      ),
    ).toEqual({ action: "stamp", orgId: "Default", createdBy: USER });
  });

  it("refuses two organisations that share a name ignoring case, whatever their ids", () => {
    expect(
      plan(
        appDescriptor({}, { orgId: "DEFAULT" }),
        metaRow("app-1", { orgId: "DEFAULT" }),
        { orgDirectory: directoryOf(["Default", "default"]) },
      ),
    ).toMatchObject({ action: "refuse", reason: "organisation-ambiguous" });
  });
});

describe("planAppRecord: partial top-level identity", () => {
  const plan = (
    d: Json,
    meta: Json | null = metaRow("app-1"),
    opts?: Parameters<typeof planAppRecord>[2],
  ) => planAppRecord(rec("app-1", d), meta, opts);

  it("fills only createdBy when top-level orgId is already present and matches", () => {
    expect(plan(appDescriptor({ orgId: ORG }))).toEqual({
      action: "stamp",
      orgId: ORG,
      createdBy: USER,
      fill: ["createdBy"],
    });
  });

  it("fills only orgId when top-level createdBy is already present and matches", () => {
    expect(plan(appDescriptor({ createdBy: USER }))).toEqual({
      action: "stamp",
      orgId: ORG,
      createdBy: USER,
      fill: ["orgId"],
    });
  });

  it("refuses when the present top-level orgId differs from the manifest by more than case", () => {
    expect(plan(appDescriptor({ orgId: "other-org" }))).toMatchObject({
      action: "refuse",
      reason: "top-level-differs-from-manifest",
    });
  });

  it("refuses when the present top-level createdBy differs from the manifest", () => {
    expect(plan(appDescriptor({ createdBy: "someone-else" }))).toMatchObject({
      action: "refuse",
      reason: "top-level-differs-from-manifest",
    });
  });

  it("refuses when the present top-level orgId is not the canonical name, even if it matches ignoring case", () => {
    expect(
      plan(
        appDescriptor({ orgId: "default" }, { orgId: "default" }),
        metaRow("app-1", { orgId: "Default" }),
        { orgDirectory: ORG_DIRECTORY },
      ),
    ).toMatchObject({
      action: "refuse",
      reason: "top-level-differs-from-manifest",
    });
  });

  it("fills createdBy and normalises the manifest when the present top-level orgId is canonical and the manifest differs by case", () => {
    expect(
      plan(
        appDescriptor({ orgId: "Default" }, { orgId: "default" }),
        metaRow("app-1", { orgId: "Default" }),
        { orgDirectory: ORG_DIRECTORY },
      ),
    ).toEqual({
      action: "stamp",
      orgId: "Default",
      createdBy: USER,
      fill: ["createdBy"],
      normaliseManifestOrgId: "default",
    });
  });

  it("keeps the import-marker refusal ahead of a partial fill", () => {
    expect(
      plan(appDescriptor({ orgId: ORG, origin: { ownership: "external" } })),
    ).toEqual({ action: "refuse", reason: "import-marker-present" });
  });

  it("still refuses a partial record whose manifest identity is missing", () => {
    const d = appDescriptor({ orgId: ORG });
    delete (d.manifest as Json).createdBy;
    expect(plan(d)).toEqual({
      action: "refuse",
      reason: "manifest-identity-missing",
    });
  });
});

describe("planAppRecord: APPROVED apps with restoreApproval", () => {
  const planWith = (status: string, restoreApproval: boolean) =>
    planAppRecord(rec("app-1", appDescriptor(), status), metaRow("app-1"), {
      restoreApproval,
    });

  it("refuses an APPROVED app without the flag", () => {
    expect(planWith("APPROVED", false)).toEqual({
      action: "refuse",
      reason: "non-draft-status",
      status: "APPROVED",
    });
  });

  it("plans an APPROVED app with the flag and marks it for approval restoration", () => {
    expect(planWith("APPROVED", true)).toEqual({
      action: "stamp",
      orgId: ORG,
      createdBy: USER,
      restoreApproval: true,
    });
  });

  it.each([["PENDING_APPROVAL"], ["REJECTED"], ["DEPRECATED"], ["UNKNOWN"]])(
    "still refuses a %s app even with the flag",
    (status) => {
      expect(planWith(status, true)).toMatchObject({
        action: "refuse",
        reason: "non-draft-status",
        status,
      });
    },
  );

  it("does not mark a DRAFT app for restoration", () => {
    expect(planWith("DRAFT", true)).toEqual({
      action: "stamp",
      orgId: ORG,
      createdBy: USER,
    });
  });

  it("still checks #META for an APPROVED app", () => {
    expect(
      planAppRecord(rec("app-1", appDescriptor(), "APPROVED"), null, {
        restoreApproval: true,
      }),
    ).toEqual({ action: "refuse", reason: "meta-row-missing" });
  });
});

// ---------------------------------------------------------------------------
// parseArgs: new flags
// ---------------------------------------------------------------------------

describe("parseArgs: restore and organisation flags", () => {
  const BASE = ["--registry-id", "r", "--apps-table", "t"];
  const savedEnv = process.env.ORGANIZATIONS_TABLE;

  beforeEach(() => {
    delete process.env.ORGANIZATIONS_TABLE;
    jest.spyOn(process, "exit").mockImplementation(((code?: number) => {
      throw new Error(`exit:${code}`);
    }) as never);
  });
  afterEach(() => {
    if (savedEnv === undefined) delete process.env.ORGANIZATIONS_TABLE;
    else process.env.ORGANIZATIONS_TABLE = savedEnv;
  });

  it("defaults: no restore, no organisations table, evidence next to the cwd", () => {
    const a = parseArgs(BASE);
    expect(a.restoreApproval).toBe(false);
    expect(a.organizationsTable).toBeUndefined();
    expect(a.restoreFromEvidence).toBeUndefined();
    expect(a.evidenceOut).toBe(
      path.join(process.cwd(), "backfill-app-record-identity.evidence.json"),
    );
  });

  it("reads --restore-approval as a boolean flag", () => {
    expect(parseArgs([...BASE, "--restore-approval"]).restoreApproval).toBe(
      true,
    );
  });

  it("reads --organizations-table", () => {
    expect(
      parseArgs([...BASE, "--organizations-table", "orgs"]).organizationsTable,
    ).toBe("orgs");
  });

  it("falls back to ORGANIZATIONS_TABLE when the flag is absent", () => {
    process.env.ORGANIZATIONS_TABLE = "env-orgs";
    expect(parseArgs(BASE).organizationsTable).toBe("env-orgs");
  });

  it("reads --evidence-out", () => {
    expect(
      parseArgs([...BASE, "--evidence-out", "/x/e.json"]).evidenceOut,
    ).toBe("/x/e.json");
  });

  it("--restore-from-evidence needs only --registry-id", () => {
    const a = parseArgs([
      "--registry-id",
      "r",
      "--restore-from-evidence",
      "/x/e.json",
    ]);
    expect(a.restoreFromEvidence).toBe("/x/e.json");
  });

  it("--restore-from-evidence cannot be combined with --restore-approval", () => {
    expect(() =>
      parseArgs([
        "--registry-id",
        "r",
        "--restore-from-evidence",
        "/x/e.json",
        "--restore-approval",
      ]),
    ).toThrow("exit:1");
  });

  it("exits 1 when --restore-from-evidence has no file", () => {
    expect(() =>
      parseArgs(["--registry-id", "r", "--restore-from-evidence"]),
    ).toThrow("exit:1");
  });

  it("usage names the restore flags", () => {
    expect(() => parseArgs([])).toThrow("exit:1");
    const usage = errLines.join("\n");
    expect(usage).toContain("--restore-approval");
    expect(usage).toContain("--organizations-table");
    expect(usage).toMatch(/non-DRAFT apps are left untouched/);
  });
});

// ---------------------------------------------------------------------------
// Runner: case-only organisation mismatch
// ---------------------------------------------------------------------------

describe("runBackfillAppRecordIdentity: case-only organisation mismatch", () => {
  const seedCaseOnly = (id = "app-1") =>
    seed(
      [rec(id, caseOnlyDescriptor({ appId: id }))],
      [metaRow(id, { orgId: "Default" })],
    );

  it("apply stamps the canonical organisation name and rewrites manifest.orgId to it", async () => {
    seedCaseOnly();

    const s = await runBackfillAppRecordIdentity({
      ...OPTS,
      dryRun: false,
      orgDirectory: ORG_DIRECTORY,
    });

    const d = parsed("app-1");
    expect(d.orgId).toBe("Default");
    expect(d.createdBy).toBe(USER);
    expect((d.manifest as Json).orgId).toBe("Default");
    expect(s).toMatchObject({ planned: 1, stamped: 1, refused: 0, errors: 0 });
  });

  it("keeps every other descriptor and manifest field exactly as it was", async () => {
    seedCaseOnly();
    const before = parsed("app-1");

    await runBackfillAppRecordIdentity({
      ...OPTS,
      dryRun: false,
      orgDirectory: ORG_DIRECTORY,
    });

    const after = parsed("app-1");
    const strip = (d: Json) => {
      const { orgId: _o, createdBy: _c, manifest, ...rest } = d;
      const { orgId: _mo, ...m } = manifest as Json;
      return { rest, m };
    };
    expect(strip(after)).toEqual(strip(before));
  });

  it("reads the organisations table (all pages, organisation rows only) when none was injected", async () => {
    seedCaseOnly();
    dynamoMock
      .on(ScanCommand)
      .resolvesOnce({
        Items: [
          { orgId: "org-000", name: "Default" },
          {
            orgId: "NAME#Default",
            itemType: "name_reservation",
            name: "Default",
          },
        ],
        LastEvaluatedKey: { orgId: "NAME#Default" },
      })
      .resolvesOnce({
        Items: [
          { orgId: "EXTERNAL_ID#Default", itemType: "org_external_id" },
          { orgId: "org-001", name: "Engineering" },
        ],
      });

    const s = await runBackfillAppRecordIdentity({
      ...OPTS,
      dryRun: false,
      organizationsTable: "orgs-table",
    });

    const scans = dynamoMock.commandCalls(ScanCommand);
    expect(scans).toHaveLength(2);
    expect(scans[0].args[0].input.TableName).toBe("orgs-table");
    expect(parsed("app-1").orgId).toBe("Default");
    expect(s.stamped).toBe(1);
  });

  it("fails before any write when the organisations table cannot be read", async () => {
    seedCaseOnly();
    dynamoMock.on(ScanCommand).rejects(new Error("AccessDenied"));

    await expect(
      runBackfillAppRecordIdentity({
        ...OPTS,
        dryRun: false,
        organizationsTable: "orgs-table",
      }),
    ).rejects.toThrow(/organisations table/i);
    expect(mockUpdateResource).not.toHaveBeenCalled();
  });

  it("reads the table strongly consistent, with the shared tombstone-aware scan", async () => {
    seedCaseOnly();
    dynamoMock.on(ScanCommand).resolves({
      Items: [{ orgId: "org-000", name: "Default" }],
    });

    await runBackfillAppRecordIdentity({
      ...OPTS,
      dryRun: true,
      organizationsTable: "orgs-table",
    });

    const input = dynamoMock.commandCalls(ScanCommand)[0].args[0].input;
    expect(input.ConsistentRead).toBe(true);
    expect(input.FilterExpression).toContain("itemType = :tombstone");
  });

  it("refuses an app whose organisation name is a tombstoned name, and writes nothing", async () => {
    seedCaseOnly();
    dynamoMock.on(ScanCommand).resolves({
      Items: [
        { orgId: "org-000", name: "Default" },
        { orgId: "NAME#default", itemType: "name_tombstone", name: "default" },
      ],
    });

    const s = await runBackfillAppRecordIdentity({
      ...OPTS,
      dryRun: false,
      organizationsTable: "orgs-table",
    });

    expect(mockUpdateResource).not.toHaveBeenCalled();
    expect(s.refusedByReason["organisation-not-found"]).toBe(1);
    expect(s.stamped).toBe(0);
  });

  it("uses the shared organisation matcher, not its own", () => {
    const source = fs.readFileSync(
      path.join(__dirname, "..", "backfill-app-record-identity.ts"),
      "utf8",
    );
    expect(source).toMatch(/from "\.\.\/src\/utils\/org-identity"/);
    expect(source).toContain("listOrganisationDirectory");
    expect(source).toContain("canonicalOrgId");
    expect(source).toContain("sameOrganisation");
    expect(source).not.toContain("loadOrgNames");
    expect(source).not.toContain("orgNames");
  });

  it("without an organisations table refuses the app, writes nothing and names the missing flag", async () => {
    seedCaseOnly();

    const s = await runBackfillAppRecordIdentity({ ...OPTS, dryRun: false });

    expect(mockUpdateResource).not.toHaveBeenCalled();
    expect(s.refusedByReason["organisations-table-required"]).toBe(1);
    expect(allOutput()).toMatch(/appId=app-1.*organisations-table-required/);
    expect(allOutput()).toContain("--organizations-table");
  });

  it("dry-run prints the per-app plan: canonical org, createdBy, the manifest rewrite and the status; writes nothing", async () => {
    seedCaseOnly();

    await runBackfillAppRecordIdentity({
      ...OPTS,
      dryRun: true,
      orgDirectory: ORG_DIRECTORY,
    });

    expect(mockUpdateResource).not.toHaveBeenCalled();
    expect(allOutput()).toMatch(
      /\[plan\] appId=app-1 orgId=Default createdBy=user-sub-4f9a2c registryStatus=DRAFT.*manifestOrgId=default->Default/,
    );
  });

  it("does not write the #META row (the reconciler mirrors it)", async () => {
    seedCaseOnly();

    await runBackfillAppRecordIdentity({
      ...OPTS,
      dryRun: false,
      orgDirectory: ORG_DIRECTORY,
    });

    // Every DynamoDB call is a read (GetCommand on #META).
    expect(
      dynamoMock.calls().every((c) => c.args[0] instanceof GetCommand),
    ).toBe(true);
  });

  it("is idempotent: a second apply finds the app already stamped", async () => {
    seedCaseOnly();
    await runBackfillAppRecordIdentity({
      ...OPTS,
      dryRun: false,
      orgDirectory: ORG_DIRECTORY,
    });
    mockUpdateResource.mockClear();

    const s = await runBackfillAppRecordIdentity({
      ...OPTS,
      dryRun: false,
      orgDirectory: ORG_DIRECTORY,
    });

    expect(mockUpdateResource).not.toHaveBeenCalled();
    expect(s).toMatchObject({ skippedAlreadyStamped: 1, planned: 0 });
  });
});

// ---------------------------------------------------------------------------
// Runner: partial top-level identity and real conflicts
// ---------------------------------------------------------------------------

describe("runBackfillAppRecordIdentity: partial identity and real conflicts", () => {
  it("apply fills only the missing top-level field and leaves the present one untouched", async () => {
    seed([rec("app-1", appDescriptor({ appId: "app-1", orgId: ORG }))]);

    const s = await runBackfillAppRecordIdentity({ ...OPTS, dryRun: false });

    const d = parsed("app-1");
    expect(d.orgId).toBe(ORG);
    expect(d.createdBy).toBe(USER);
    expect(s).toMatchObject({ planned: 1, stamped: 1, refused: 0 });
  });

  it("dry-run labels the partial fill in the plan", async () => {
    seed([rec("app-1", appDescriptor({ appId: "app-1", orgId: ORG }))]);

    await runBackfillAppRecordIdentity({ ...OPTS, dryRun: true });

    expect(allOutput()).toMatch(/appId=app-1.*writes=createdBy/);
  });

  it("refuses a real conflict with its reason code and a clear detail, writes nothing, leaks no values", async () => {
    seed(
      [rec("app-1", appDescriptor({}, { orgId: "default-org" }))],
      [metaRow("app-1", { orgId: "Default" })],
    );

    const s = await runBackfillAppRecordIdentity({
      ...OPTS,
      dryRun: false,
      orgDirectory: ORG_DIRECTORY,
    });

    expect(mockUpdateResource).not.toHaveBeenCalled();
    expect(s.refusedByReason["meta-differs-from-manifest"]).toBe(1);
    const line = allOutput()
      .split("\n")
      .find((l) => l.includes("[REFUSED]") && l.includes("appId=app-1"))!;
    expect(line).toContain("reason=meta-differs-from-manifest");
    expect(line).toMatch(/more than letter case/);
    expect(line).not.toContain("default-org");
    expect(line).not.toContain("Default");
    expect(exitCodeForSummary(s)).toBe(1);
  });

  it("lists every refusal in the printed plan, not only non-DRAFT ones", async () => {
    seed(
      [rec("app-1", appDescriptor({}, { orgId: "default-org" }))],
      [metaRow("app-1", { orgId: "Default" })],
    );

    await runBackfillAppRecordIdentity({
      ...OPTS,
      dryRun: true,
      orgDirectory: ORG_DIRECTORY,
    });

    expect(allOutput()).toMatch(
      /\[plan\] appId=app-1 refused reason=meta-differs-from-manifest/,
    );
  });

  it("a refused conflict does not block the case-only and partial apps next to it", async () => {
    seed(
      [
        rec("bad", appDescriptor({ appId: "bad" }, { orgId: "default-org" })),
        rec("case", caseOnlyDescriptor({ appId: "case" })),
        rec(
          "part",
          appDescriptor(
            { appId: "part", orgId: "Default" },
            { orgId: "Default" },
          ),
        ),
      ],
      [
        metaRow("bad", { orgId: "Default" }),
        metaRow("case", { orgId: "Default" }),
        metaRow("part", { orgId: "Default" }),
      ],
    );

    const s = await runBackfillAppRecordIdentity({
      ...OPTS,
      dryRun: false,
      orgDirectory: ORG_DIRECTORY,
    });

    expect(s).toMatchObject({ planned: 2, stamped: 2, refused: 1, errors: 0 });
    expect(parsed("bad")).not.toHaveProperty("createdBy");
  });
});

// ---------------------------------------------------------------------------
// Runner: --restore-approval
// ---------------------------------------------------------------------------

describe("runBackfillAppRecordIdentity: restoreApproval", () => {
  const evidencePath = () => path.join(scratchDir, "evidence.json");
  const readEvidence = () =>
    JSON.parse(fs.readFileSync(evidencePath(), "utf8")) as {
      runId: string;
      mode: string;
      needsReapproval: { id: string; kind: string; priorStatus: string }[];
    };
  const run = (over: Record<string, unknown> = {}) =>
    runBackfillAppRecordIdentity({
      ...OPTS,
      dryRun: false,
      restoreApproval: true,
      evidenceOut: evidencePath(),
      orgDirectory: ORG_DIRECTORY,
      ...over,
    });
  const seedApproved = () => {
    seed(
      [rec("live", caseOnlyDescriptor({ appId: "live" }), "APPROVED")],
      [metaRow("live", { orgId: "Default" })],
    );
    statusAfterUpdate = "DRAFT"; // the registry demotes on a content edit
  };

  it("writes the identity, then submits and decides to restore APPROVED, in that order", async () => {
    seedApproved();

    const s = await run();

    const order = events.filter((e) => /^(update|submit|decide):live$/.test(e));
    expect(order).toEqual(["update:live", "submit:live", "decide:live"]);
    expect(registry.get("live")!.status).toBe("APPROVED");
    expect(parsed("live").orgId).toBe("Default");
    expect(s).toMatchObject({
      stamped: 1,
      restored: 1,
      needsReapproval: 0,
      statusChanged: 0,
      errors: 0,
    });
    expect(exitCodeForSummary(s)).toBe(0);
  });

  it("decides with APPROVED on the agent resource type and a reason that records the prior APPROVED status", async () => {
    seedApproved();

    await run();

    const call = mockUpdateResourceStatus.mock.calls[0];
    expect(call.slice(0, 3)).toEqual(["agent", "live", "APPROVED"]);
    expect(decideReasons[0]).toMatch(/backfill-app-record-identity/);
    expect(decideReasons[0]).toMatch(/prior APPROVED/);
  });

  it("does not call decide when the registry auto-approves on submit", async () => {
    seedApproved();
    autoApprove = true;

    const s = await run();

    expect(mockUpdateResourceStatus).not.toHaveBeenCalled();
    expect(s).toMatchObject({ restored: 1, needsReapproval: 0 });
  });

  it("makes no approval calls when the write did not demote the record", async () => {
    seed(
      [rec("live", caseOnlyDescriptor({ appId: "live" }), "APPROVED")],
      [metaRow("live", { orgId: "Default" })],
    );

    const s = await run();

    expect(mockSubmitForApproval).not.toHaveBeenCalled();
    expect(s).toMatchObject({ stamped: 1, restored: 0, needsReapproval: 0 });
  });

  it("paces the approval calls with the configured delay", async () => {
    seedApproved();

    await run({
      delayMs: 7,
      sleepFn: async (ms: number) => {
        events.push(`sleep:${ms}`);
      },
    });

    const at = (e: string) => events.indexOf(e);
    const between = (a: string, b: string) =>
      events.slice(at(a), at(b)).includes("sleep:7");
    expect(between("update:live", "submit:live")).toBe(true);
    expect(between("submit:live", "decide:live")).toBe(true);
  });

  it("records a failed submit as needsReapproval, keeps going, exits non-zero and names the app in the evidence file", async () => {
    seed(
      [
        rec("live", caseOnlyDescriptor({ appId: "live" }), "APPROVED"),
        rec("other", caseOnlyDescriptor({ appId: "other" }), "DRAFT"),
      ],
      [
        metaRow("live", { orgId: "Default" }),
        metaRow("other", { orgId: "Default" }),
      ],
    );
    statusAfterUpdate = "DRAFT";
    mockSubmitForApproval.mockRejectedValueOnce(new Error("Throttled"));

    const s = await run();

    expect(s).toMatchObject({
      stamped: 2,
      restored: 0,
      needsReapproval: 1,
    });
    expect(parsed("other").orgId).toBe("Default");
    expect(exitCodeForSummary(s)).toBe(1);
    const ev = readEvidence();
    expect(ev.mode).toBe("APPLY");
    expect(ev.runId).toMatch(/\S+/);
    expect(ev.needsReapproval).toEqual([
      { id: "live", kind: "agent", priorStatus: "APPROVED" },
    ]);
    const line = allOutput()
      .split("\n")
      .find((l) => l.includes("needsReapproval") && l.includes("appId=live"))!;
    expect(line).toBeDefined();
    expect(line).not.toContain(USER);
  });

  it("records a failed decide as needsReapproval", async () => {
    seedApproved();
    mockUpdateResourceStatus.mockRejectedValueOnce(new Error("Denied"));

    const s = await run();

    expect(s.needsReapproval).toBe(1);
    expect(readEvidence().needsReapproval.map((e) => e.id)).toEqual(["live"]);
  });

  it("records an approval that ends in any other status as needsReapproval", async () => {
    seedApproved();
    mockUpdateResourceStatus.mockImplementationOnce(
      async (_t: string, id: string) => ({
        recordId: id,
        name: "",
        status: "REJECTED",
      }),
    );

    const s = await run();

    expect(s.needsReapproval).toBe(1);
    expect(exitCodeForSummary(s)).toBe(1);
  });

  it("a DRAFT app planned in the same run is stamped without any approval call", async () => {
    seed(
      [rec("draft", caseOnlyDescriptor({ appId: "draft" }), "DRAFT")],
      [metaRow("draft", { orgId: "Default" })],
    );

    const s = await run();

    expect(mockSubmitForApproval).not.toHaveBeenCalled();
    expect(s).toMatchObject({ stamped: 1, restored: 0, needsReapproval: 0 });
  });

  it("dry-run plans the restoration but calls nothing and writes no evidence file", async () => {
    seedApproved();

    await run({ dryRun: true });

    expect(mockUpdateResource).not.toHaveBeenCalled();
    expect(mockSubmitForApproval).not.toHaveBeenCalled();
    expect(fs.existsSync(evidencePath())).toBe(false);
    expect(allOutput()).toMatch(
      /\[plan\] appId=live orgId=Default .*registryStatus=APPROVED.*restoreApproval=submit\+decide/,
    );
  });

  it("without the flag an APPROVED app is still refused and no evidence file is written", async () => {
    seedApproved();

    const s = await run({ restoreApproval: false });

    expect(mockUpdateResource).not.toHaveBeenCalled();
    expect(s.refusedByReason["non-draft-status"]).toBe(1);
    expect(fs.existsSync(evidencePath())).toBe(false);
  });

  it("an apply with the flag writes an evidence file even when nothing needs re-approval", async () => {
    seedApproved();

    await run();

    expect(readEvidence().needsReapproval).toEqual([]);
  });

  it("refuses with changed-since-plan when an APPROVED app was demoted between the scan and the write", async () => {
    seedApproved();
    mockGetResource.mockImplementationOnce(async (_t: string, id: string) => {
      const r = registry.get(id)!;
      r.status = "DRAFT";
      return { ...r };
    });

    const s = await run();

    expect(mockUpdateResource).not.toHaveBeenCalled();
    expect(s.refusedByReason["changed-since-plan"]).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// Standalone recovery: --restore-from-evidence
// ---------------------------------------------------------------------------

describe("runRestoreFromEvidence", () => {
  const evidencePath = () => path.join(scratchDir, "evidence.json");
  const writeEvidence = (
    entries: { id: string; kind: string; priorStatus: string }[],
  ) =>
    fs.writeFileSync(
      evidencePath(),
      JSON.stringify({ runId: "r-1", mode: "APPLY", needsReapproval: entries }),
    );
  const stamped = (over: Json = {}) =>
    appDescriptor({ orgId: "Default", createdBy: USER, ...over });
  const run = (over: Record<string, unknown> = {}) =>
    runRestoreFromEvidence({
      registryId: "reg-1",
      region: "us-west-2",
      evidencePath: evidencePath(),
      dryRun: false,
      delayMs: 0,
      sleepFn: async () => {},
      ...over,
    });
  const entry = (id: string, priorStatus = "APPROVED") => ({
    id,
    kind: "agent",
    priorStatus,
  });

  it("restores a stamped DRAFT app listed with priorStatus APPROVED", async () => {
    seed([rec("a", stamped({ appId: "a" }), "DRAFT")]);
    writeEvidence([entry("a")]);

    const s = await run();

    expect(registry.get("a")!.status).toBe("APPROVED");
    expect(s).toMatchObject({ restored: 1, needsReapproval: 0, refused: 0 });
    expect(mockUpdateResource).not.toHaveBeenCalled();
  });

  it("dry-run prints the plan and calls nothing", async () => {
    seed([rec("a", stamped({ appId: "a" }), "DRAFT")]);
    writeEvidence([entry("a")]);

    await run({ dryRun: true });

    expect(mockSubmitForApproval).not.toHaveBeenCalled();
    expect(allOutput()).toMatch(/\[restore\] PLAN appId=a currentStatus=DRAFT/);
  });

  it("refuses an id whose evidence priorStatus is not APPROVED, without any registry call for it", async () => {
    seed([rec("a", stamped({ appId: "a" }), "DRAFT")]);
    writeEvidence([entry("a", "DRAFT")]);

    const s = await run();

    expect(mockGetResource).not.toHaveBeenCalled();
    expect(mockSubmitForApproval).not.toHaveBeenCalled();
    expect(s.refused).toBe(1);
    expect(exitCodeForSummary(s)).toBe(1);
  });

  it("refuses a record that carries no top-level identity (the backfill did not stamp it)", async () => {
    seed([rec("a", appDescriptor({ appId: "a" }), "DRAFT")]);
    writeEvidence([entry("a")]);

    const s = await run();

    expect(mockSubmitForApproval).not.toHaveBeenCalled();
    expect(s.refused).toBe(1);
  });

  it("is a no-op for an app that is already APPROVED", async () => {
    seed([rec("a", stamped({ appId: "a" }), "APPROVED")]);
    writeEvidence([entry("a")]);

    const s = await run();

    expect(mockSubmitForApproval).not.toHaveBeenCalled();
    expect(s).toMatchObject({ alreadyApproved: 1, refused: 0 });
    expect(exitCodeForSummary(s)).toBe(0);
  });

  it("refuses an app in a status the restoration cannot start from", async () => {
    seed([rec("a", stamped({ appId: "a" }), "REJECTED")]);
    writeEvidence([entry("a")]);

    const s = await run();

    expect(mockSubmitForApproval).not.toHaveBeenCalled();
    expect(s.refused).toBe(1);
  });

  it("refuses an app that carries an import marker", async () => {
    seed([
      rec(
        "a",
        stamped({ appId: "a", origin: { ownership: "external" } }),
        "DRAFT",
      ),
    ]);
    writeEvidence([entry("a")]);

    const s = await run();

    expect(mockSubmitForApproval).not.toHaveBeenCalled();
    expect(s.refused).toBe(1);
  });

  it("counts a failed restoration as needsReapproval and carries on with the next id", async () => {
    seed([
      rec("a", stamped({ appId: "a" }), "DRAFT"),
      rec("b", stamped({ appId: "b" }), "DRAFT"),
    ]);
    writeEvidence([entry("a"), entry("b")]);
    mockSubmitForApproval.mockRejectedValueOnce(new Error("Throttled"));

    const s = await run();

    expect(s).toMatchObject({ restored: 1, needsReapproval: 1 });
    expect(exitCodeForSummary(s)).toBe(1);
  });

  it("rejects, naming the file, when the evidence file is missing or not JSON", async () => {
    await expect(
      run({ evidencePath: path.join(scratchDir, "none.json") }),
    ).rejects.toThrow(/none\.json/);
    fs.writeFileSync(evidencePath(), "{nope");
    await expect(run()).rejects.toThrow(/not valid JSON/);
    expect(mockGetResource).not.toHaveBeenCalled();
  });
});
