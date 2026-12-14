/**
 * Platform check function (CIT-815, decision D15 option A).
 *
 * Under the strict live-membership mode the deploy verification lost its two
 * query checks (the agent list and the Code tab's agent code read), because
 * the operator host has no Cognito user. This function runs the same
 * questions server-side with its own service identity and answers with
 * counts and states only.
 *
 * What these tests pin:
 *   - the counts, for the agent list (state mapping, rows the list drops) and
 *     for the code binding (each way getAgentCode would answer);
 *   - the output holds no tenant content: every string leaf is a fixed
 *     literal, whatever the rows contain;
 *   - the function only reads (Scan, GetObject) and never echoes an error
 *     message or an input value;
 *   - the row and state rules match the agent config resolver's own.
 */
import { createHash } from "crypto";
import { Readable } from "stream";
import { mockClient } from "aws-sdk-client-mock";
import { DynamoDBDocumentClient, ScanCommand } from "@aws-sdk/lib-dynamodb";
import { GetObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { sdkStreamMixin } from "@smithy/util-stream";

const ddbMock = mockClient(DynamoDBDocumentClient);
const s3Mock = mockClient(S3Client);

import {
  classifyStoredAgentState,
  handler,
  isSeedPointerRow,
  servedAgentState,
} from "../platform-check";
import {
  isSeedPointerRow as resolverIsSeedPointerRow,
  toSchemaAgentState,
} from "../agent-config-resolver";

const SHARED_ORG = "All Organizations";
const SECRET_NAME = "Tenant Secret Agent Name";
const SECRET_ORG = "org-secret-tenant";
const SECRET_ID = "rec-secret-id";
const SECRET_CODE = "def handler(event, context):\n    return 'secret-body'\n";

const sha = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");

function body(text: string) {
  return sdkStreamMixin(Readable.from([Buffer.from(text, "utf-8")]));
}

interface Row {
  [key: string]: unknown;
}

/** One scan: each argument is one page, every page but the last has a next key. */
function scanReturns(...pages: Row[][]): void {
  const cmd = ddbMock.on(ScanCommand);
  pages.forEach((items, i) => {
    const last = i === pages.length - 1;
    cmd.resolvesOnce({
      Items: items,
      ...(last ? {} : { LastEvaluatedKey: { agentId: `page-${i}` } }),
    });
  });
}

/** An agent row, bound to its own scoped key unless `extra` says otherwise. */
function row(agentId: string, extra: Row = {}): Row {
  return {
    agentId,
    orgId: SECRET_ORG,
    name: SECRET_NAME,
    state: "active",
    registryStatus: "APPROVED",
    config: JSON.stringify({ name: SECRET_NAME, filename: "agent.py" }),
    ...extra,
  };
}

function bound(agentId: string, code = SECRET_CODE, extra: Row = {}): Row {
  return row(agentId, {
    codeKey: `agents/${agentId}/agent.py`,
    codeSha256: sha(code),
    ...extra,
  });
}

/** Wires the S3 mock: a key maps to its object text, or to an error name. */
function objects(map: Record<string, string | { error: string }>): void {
  s3Mock.on(GetObjectCommand).callsFake((input: { Key: string }) => {
    const hit = map[input.Key];
    if (hit === undefined) {
      const e = new Error("The specified key does not exist.");
      e.name = "NoSuchKey";
      return Promise.reject(e);
    }
    if (typeof hit === "string") return Promise.resolve({ Body: body(hit) });
    const e = new Error(`AWS said: ${SECRET_NAME}`);
    e.name = hit.error;
    return Promise.reject(e);
  });
}

type Json = Record<string, unknown>;

async function run(event: unknown): Promise<Json> {
  return (await handler(event as never)) as unknown as Json;
}

/** Every string leaf of a JSON value. */
function stringLeaves(v: unknown, out: string[] = []): string[] {
  if (typeof v === "string") out.push(v);
  else if (Array.isArray(v)) v.forEach((x) => stringLeaves(x, out));
  else if (v && typeof v === "object")
    Object.values(v).forEach((x) => stringLeaves(x, out));
  return out;
}

/** Every key of a JSON value, at any depth. */
function allKeys(v: unknown, out: string[] = []): string[] {
  if (Array.isArray(v)) v.forEach((x) => allKeys(x, out));
  else if (v && typeof v === "object")
    for (const [k, x] of Object.entries(v)) {
      out.push(k);
      allKeys(x, out);
    }
  return out;
}

beforeEach(() => {
  ddbMock.reset();
  s3Mock.reset();
  process.env.AGENT_CONFIG_TABLE = "citadel-agents-test";
  process.env.AGENT_BUCKET_NAME = "citadel-code-test-123456789012-us-east-1";
  process.env.ENVIRONMENT = "test";
  delete process.env.PLATFORM_CHECK_MAX_OBJECTS;
  jest.spyOn(console, "warn").mockImplementation(() => undefined);
  jest.spyOn(console, "error").mockImplementation(() => undefined);
  jest.spyOn(console, "log").mockImplementation(() => undefined);
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe("platform-check: list-agents", () => {
  it("counts rows by the state the list serves, and skips seed pointer rows", async () => {
    scanReturns([
      row("a1", { state: "active" }),
      row("a2", { state: "inactive" }),
      row("a3", { state: "maintenance" }),
      row("a4", { state: undefined }),
      row("a5", { state: "pending" }),
      row("a6", { state: "retired-by-hand" }),
      // seed pointer: no config of its own, only a back-pointer
      { agentId: "slug", registryRecordId: "a1" },
    ]);
    const out = await run({ check: "list-agents" });
    const c = (out.checks as Json)["list-agents"] as Json;
    expect(c).toEqual({
      status: "PASS",
      rows: 6,
      rowsWithoutAgentId: 0,
      stored: {
        active: 1,
        inactive: 1,
        maintenance: 1,
        absent: 1,
        pending: 1,
        unmapped: 1,
      },
      notRunnable: 1,
    });
    expect(out.overall).toBe("PASS");
  });

  it("fails when a row has no agent id, because the list would drop it", async () => {
    scanReturns([row("a1"), row("", {}), { orgId: SECRET_ORG, config: "{}" }]);
    const out = await run({ check: "list-agents" });
    const c = (out.checks as Json)["list-agents"] as Json;
    expect(c.status).toBe("FAIL");
    expect(c.rowsWithoutAgentId).toBe(2);
    expect(c.rows).toBe(3);
    expect(out.overall).toBe("FAIL");
  });

  it("follows the scan across pages", async () => {
    scanReturns([row("a1"), row("a2")], [row("a3")]);
    const out = await run({ check: "list-agents" });
    const c = (out.checks as Json)["list-agents"] as Json;
    expect(c.rows).toBe(3);
    expect(ddbMock.commandCalls(ScanCommand)).toHaveLength(2);
  });

  it("reports an incomplete scan as an error and never as a pass", async () => {
    ddbMock.on(ScanCommand).resolves({
      Items: [row("a1")],
      LastEvaluatedKey: { agentId: "more" },
    });
    const out = await run({ check: "list-agents" });
    const c = (out.checks as Json)["list-agents"] as Json;
    expect(c).toEqual({ status: "ERROR", reason: "scan_incomplete" });
    expect(out.overall).toBe("ERROR");
  });
});

describe("platform-check: code-binding", () => {
  it("counts each way getAgentCode would answer, by organisation class", async () => {
    scanReturns([
      bound("ok-sys", SECRET_CODE, { orgId: SHARED_ORG }),
      bound("ok-ten"),
      row("unbound-ten"),
      bound("gone-ten"),
      bound("bad-digest", SECRET_CODE, { codeSha256: sha("something else") }),
      bound("wrong-key", SECRET_CODE, { codeKey: "agents/other/agent.py" }),
      bound("bad-name", SECRET_CODE, {
        config: JSON.stringify({ filename: "../escape.py" }),
      }),
      bound("denied"),
      bound("no-org", SECRET_CODE, { orgId: undefined }),
    ]);
    objects({
      "agents/ok-sys/agent.py": SECRET_CODE,
      "agents/ok-ten/agent.py": SECRET_CODE,
      "agents/bad-digest/agent.py": SECRET_CODE,
      "agents/denied/agent.py": { error: "AccessDenied" },
      "agents/no-org/agent.py": SECRET_CODE,
    });
    const out = await run({ check: "code-binding" });
    const c = (out.checks as Json)["code-binding"] as Json;
    expect(c.status).toBe("FAIL");
    expect(c.totals).toEqual({
      rows: 9,
      unbound: 1,
      boundOk: 3,
      objectMissing: 1,
      keyMismatch: 1,
      digestMismatch: 1,
      invalidKey: 1,
      readError: 1,
      notChecked: 0,
    });
    const byClass = c.byClass as Record<string, Json>;
    expect(byClass.system.boundOk).toBe(1);
    expect(byClass.system.rows).toBe(1);
    expect(byClass.tenant.rows).toBe(7);
    expect(byClass.unknown.rows).toBe(1);
    expect(byClass.unknown.boundOk).toBe(1);
  });

  it("passes when every bound row reads cleanly, an unbound row and a missing object included", async () => {
    scanReturns([bound("a1"), bound("a2"), row("a3"), bound("a4")]);
    objects({
      "agents/a1/agent.py": SECRET_CODE,
      "agents/a2/agent.py": SECRET_CODE,
    });
    const out = await run({ check: "code-binding" });
    const c = (out.checks as Json)["code-binding"] as Json;
    expect(c.status).toBe("PASS");
    expect((c.totals as Json).objectMissing).toBe(1);
    expect((c.totals as Json).boundOk).toBe(2);
    expect((c.totals as Json).unbound).toBe(1);
  });

  it("counts bound and unbound rows by registry status, with unknown statuses as other", async () => {
    scanReturns([
      bound("d1", SECRET_CODE, { registryStatus: "DRAFT" }),
      row("d2", { registryStatus: "DRAFT" }),
      bound("p1", SECRET_CODE, { registryStatus: "<script>alert(1)</script>" }),
      bound("n1", SECRET_CODE, { registryStatus: undefined }),
    ]);
    objects({
      "agents/d1/agent.py": SECRET_CODE,
      "agents/p1/agent.py": SECRET_CODE,
      "agents/n1/agent.py": SECRET_CODE,
    });
    const out = await run({ check: "code-binding" });
    const c = (out.checks as Json)["code-binding"] as Json;
    expect(c.byStatus).toEqual({
      DRAFT: { rows: 2, bound: 1, unbound: 1 },
      other: { rows: 1, bound: 1, unbound: 0 },
      none: { rows: 1, bound: 1, unbound: 0 },
    });
  });

  it("stops reading objects at the cap and says how many it did not check", async () => {
    process.env.PLATFORM_CHECK_MAX_OBJECTS = "2";
    scanReturns([bound("a1"), bound("a2"), bound("a3"), bound("a4")]);
    objects({
      "agents/a1/agent.py": SECRET_CODE,
      "agents/a2/agent.py": SECRET_CODE,
      "agents/a3/agent.py": SECRET_CODE,
      "agents/a4/agent.py": SECRET_CODE,
    });
    const out = await run({ check: "code-binding" });
    const c = (out.checks as Json)["code-binding"] as Json;
    expect((c.totals as Json).boundOk).toBe(2);
    expect((c.totals as Json).notChecked).toBe(2);
    expect(c.status).toBe("ERROR");
    expect(c.reason).toBe("object_cap_reached");
    expect(s3Mock.commandCalls(GetObjectCommand)).toHaveLength(2);
  });
});

describe("platform-check: what the output may hold", () => {
  const HOSTILE = [
    SECRET_NAME,
    SECRET_ORG,
    SECRET_ID,
    "secret-body",
    "AWS said",
    "does not exist",
    "<script>",
    "retired-by-hand",
  ];

  async function everything(): Promise<Json> {
    scanReturns([
      bound(SECRET_ID),
      bound("x2", SECRET_CODE, { state: "retired-by-hand" }),
      bound("x3", SECRET_CODE, { registryStatus: "<script>alert(1)</script>" }),
      bound("x4"),
      bound("x5", SECRET_CODE, { codeSha256: sha("different") }),
      bound("x6"),
    ]);
    objects({
      [`agents/${SECRET_ID}/agent.py`]: SECRET_CODE,
      "agents/x2/agent.py": SECRET_CODE,
      "agents/x3/agent.py": SECRET_CODE,
      "agents/x5/agent.py": SECRET_CODE,
      "agents/x6/agent.py": { error: "InternalError" },
    });
    return run({ check: "all" });
  }

  it("holds no name, id, organisation, code or error text, whatever the rows contain", async () => {
    const text = JSON.stringify(await everything());
    for (const needle of HOSTILE) {
      expect(text).not.toContain(needle);
    }
  });

  it("holds only fixed literals as strings", async () => {
    const out = await everything();
    const allowed = new Set([
      "PASS",
      "FAIL",
      "ERROR",
      "test", // the environment name
    ]);
    const isoTime = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
    for (const s of stringLeaves(out)) {
      expect(allowed.has(s) || isoTime.test(s)).toBe(true);
    }
  });

  it("uses only the fixed key names, none of them taken from a row", async () => {
    const out = await everything();
    const fixed = new Set([
      "version",
      "environment",
      "generatedAt",
      "overall",
      "checks",
      "list-agents",
      "code-binding",
      "status",
      "reason",
      "rows",
      "rowsWithoutAgentId",
      "stored",
      "active",
      "inactive",
      "maintenance",
      "absent",
      "pending",
      "unmapped",
      "notRunnable",
      "totals",
      "byClass",
      "byStatus",
      "system",
      "tenant",
      "unknown",
      "unbound",
      "boundOk",
      "objectMissing",
      "keyMismatch",
      "digestMismatch",
      "invalidKey",
      "readError",
      "notChecked",
      "bound",
      "DRAFT",
      "PENDING_APPROVAL",
      "APPROVED",
      "REJECTED",
      "DEPRECATED",
      "none",
      "other",
    ]);
    for (const k of allKeys(out)) {
      expect({ k, ok: fixed.has(k) }).toEqual({ k, ok: true });
    }
  });

  it("only reads: Scan on the agent table and GetObject on the code bucket", async () => {
    await everything();
    for (const call of ddbMock.calls()) {
      expect(call.args[0]).toBeInstanceOf(ScanCommand);
      expect((call.args[0].input as { TableName: string }).TableName).toBe(
        "citadel-agents-test",
      );
    }
    for (const call of s3Mock.calls()) {
      expect(call.args[0]).toBeInstanceOf(GetObjectCommand);
      expect((call.args[0].input as { Bucket: string }).Bucket).toBe(
        "citadel-code-test-123456789012-us-east-1",
      );
    }
  });
});

describe("platform-check: failures and input", () => {
  it("answers a scan failure with a fixed reason and not the error text", async () => {
    ddbMock.on(ScanCommand).rejects(new Error(`boom ${SECRET_NAME}`));
    const out = await run({ check: "list-agents" });
    expect((out.checks as Json)["list-agents"]).toEqual({
      status: "ERROR",
      reason: "scan_failed",
    });
    expect(JSON.stringify(out)).not.toContain(SECRET_NAME);
    expect(out.overall).toBe("ERROR");
  });

  it("answers an unknown check with a fixed error and does not echo it, and reads nothing", async () => {
    const out = await run({ check: `drop-tables ${SECRET_NAME}` });
    expect(out.overall).toBe("ERROR");
    expect(out.reason).toBe("unknown_check");
    expect(JSON.stringify(out)).not.toContain(SECRET_NAME);
    expect(ddbMock.calls()).toHaveLength(0);
    expect(s3Mock.calls()).toHaveLength(0);
  });

  it("runs both checks when no check is named, or all", async () => {
    scanReturns([bound("a1")]);
    objects({ "agents/a1/agent.py": SECRET_CODE });
    const out = await run({});
    expect(ddbMock.commandCalls(ScanCommand)).toHaveLength(1);
    expect(Object.keys(out.checks as Json).sort()).toEqual([
      "code-binding",
      "list-agents",
    ]);
  });

  it("answers a missing configuration with a fixed error and reads nothing", async () => {
    delete process.env.AGENT_BUCKET_NAME;
    const out = await run({ check: "code-binding" });
    expect(out.reason ?? (out.checks as Json)["code-binding"]).toBeDefined();
    expect(ddbMock.calls()).toHaveLength(0);
    expect(out.overall).toBe("ERROR");
  });

  it("ignores an event that is not an object", async () => {
    scanReturns([bound("a1")]);
    objects({ "agents/a1/agent.py": SECRET_CODE });
    const out = await run("not an object");
    expect(out.overall).toBeDefined();
  });
});

describe("platform-check: same rules as the agent config resolver", () => {
  const STORED: unknown[] = [
    undefined,
    null,
    "",
    "active",
    "inactive",
    "maintenance",
    "pending",
    "Active",
    "deleted",
    5,
    {},
  ];

  it.each(STORED.map((s) => [JSON.stringify(s) ?? "undefined", s]))(
    "serves stored state %s as the resolver does",
    (_label, stored) => {
      expect(servedAgentState(classifyStoredAgentState(stored))).toBe(
        toSchemaAgentState(stored),
      );
    },
  );

  const ROWS: Array<Record<string, unknown> | null | undefined> = [
    null,
    undefined,
    {},
    { agentId: "a", config: "{}" },
    { agentId: "a", _canonicalRecordId: "b" },
    { agentId: "a", _canonicalRecordId: "" },
    { agentId: "a", registryRecordId: "b" },
    { agentId: "a", registryRecordId: "b", config: "{}" },
    { agentId: "a", registryRecordId: "b", config: "" },
    { agentId: "a", registryRecordId: "b", config: null },
    { agentId: "a", registryRecordId: "" },
  ];

  it.each(ROWS.map((r) => [JSON.stringify(r) ?? "undefined", r]))(
    "recognises a seed pointer row like the resolver: %s",
    (_label, item) => {
      expect(isSeedPointerRow(item)).toBe(resolverIsSeedPointerRow(item));
    },
  );
});
