/**
 * CIT-863: the start pre-flight names every agent of a workflow that cannot
 * run (no code binding; not APPROVED under strict governance) before any node
 * is dispatched. The rules mirror the worker's code-binding refusal
 * (arbiter/workerWrapper/index.py load_file_from_s3_into_tmp) and the step
 * runner's dispatch gate (arbiter/governance/record_approval.py decide).
 */
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, BatchGetCommand } from "@aws-sdk/lib-dynamodb";
import { mockClient } from "aws-sdk-client-mock";

const mockMode = jest.fn();
const mockEffectiveAt = jest.fn();
jest.mock("../../../utils/governance-flag", () => ({
  ...jest.requireActual("../../../utils/governance-flag"),
  resolveEnforcementModeForOrgName: (...a: unknown[]) => mockMode(...a),
  resolveEffectiveAtForOrgName: (...a: unknown[]) => mockEffectiveAt(...a),
}));

import {
  findUnrunnableAgents,
  describeUnrunnableAgents,
  AGENT_PREFLIGHT_READ_ATTRIBUTES,
} from "../workflow-agent-preflight";

const ddbMock = mockClient(DynamoDBDocumentClient);
const TABLE = "citadel-agents-test";

const BOUND = { codeKey: "agents/a/x.py", codeSha256: "abc" };

function defn(...agentIds: Array<string | undefined>): string {
  return JSON.stringify({
    nodes: agentIds.map((agentId, i) => ({ id: `n${i + 1}`, agentId })),
    edges: [],
  });
}

function rows(items: Array<Record<string, unknown>>): void {
  ddbMock.on(BatchGetCommand).resolves({ Responses: { [TABLE]: items } });
}

// The mock replaces `send` on the document client class, so any instance is
// served by it.
function runWith(definition: string, orgName = "Default") {
  return findUnrunnableAgents({
    docClient: DynamoDBDocumentClient.from(new DynamoDBClient({})),
    definition,
    orgName,
  });
}

describe("findUnrunnableAgents", () => {
  let warn: jest.SpyInstance;
  let error: jest.SpyInstance;

  beforeEach(() => {
    ddbMock.reset();
    mockMode.mockReset().mockResolvedValue("strict");
    mockEffectiveAt.mockReset().mockResolvedValue(null);
    process.env.AGENT_CONFIG_TABLE = TABLE;
    warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);
    error = jest.spyOn(console, "error").mockImplementation(() => undefined);
  });

  afterEach(() => {
    warn.mockRestore();
    error.mockRestore();
  });

  test("an agent with a code binding and APPROVED status needs nothing", async () => {
    rows([{ agentId: "a1", name: "A1", registryStatus: "APPROVED", ...BOUND }]);
    expect(await runWith(defn("a1"))).toEqual([]);
  });

  test("an agent without codeKey and codeSha256 needs code, in every governance mode", async () => {
    for (const mode of ["permissive", "shadow", "strict"]) {
      mockMode.mockResolvedValue(mode);
      rows([{ agentId: "a1", name: "A1", registryStatus: "APPROVED" }]);
      expect(await runWith(defn("a1"))).toEqual([
        { agentId: "a1", name: "A1", needs: ["code"] },
      ]);
    }
  });

  test.each([
    ["only codeKey", { codeKey: "agents/a/x.py" }],
    ["only codeSha256", { codeSha256: "abc" }],
    ["an empty codeKey", { codeKey: "", codeSha256: "abc" }],
    ["an empty codeSha256", { codeKey: "agents/a/x.py", codeSha256: "" }],
    ["a non-string codeKey", { codeKey: 7, codeSha256: "abc" }],
  ])("%s is not a code binding", async (_label, fields) => {
    rows([
      { agentId: "a1", name: "A1", registryStatus: "APPROVED", ...fields },
    ]);
    expect(await runWith(defn("a1"))).toEqual([
      { agentId: "a1", name: "A1", needs: ["code"] },
    ]);
  });

  test("a DRAFT agent needs approval under strict", async () => {
    rows([{ agentId: "a1", name: "A1", registryStatus: "DRAFT", ...BOUND }]);
    expect(await runWith(defn("a1"))).toEqual([
      { agentId: "a1", name: "A1", needs: ["approval"] },
    ]);
  });

  test("an unbound DRAFT agent needs code and approval under strict", async () => {
    rows([{ agentId: "a1", name: "A1", registryStatus: "DRAFT" }]);
    expect(await runWith(defn("a1"))).toEqual([
      { agentId: "a1", name: "A1", needs: ["code", "approval"] },
    ]);
  });

  test.each(["shadow", "permissive"])(
    "a DRAFT agent is not refused under %s (the dispatch gate only logs would_block)",
    async (mode) => {
      mockMode.mockResolvedValue(mode);
      rows([{ agentId: "a1", name: "A1", registryStatus: "DRAFT", ...BOUND }]);
      expect(await runWith(defn("a1"))).toEqual([]);
    },
  );

  test("the mode and cutoff are resolved for the organisation name", async () => {
    rows([{ agentId: "a1", name: "A1", registryStatus: "DRAFT", ...BOUND }]);
    await runWith(defn("a1"), "Acme");
    expect(mockMode).toHaveBeenCalledWith("Acme");
  });

  test("the governance mode is not read when every agent is APPROVED", async () => {
    rows([{ agentId: "a1", name: "A1", registryStatus: "APPROVED", ...BOUND }]);
    await runWith(defn("a1"));
    expect(mockMode).not.toHaveBeenCalled();
  });

  describe("an agent row with no registryStatus field (strict)", () => {
    test("is excused when it was created before the cutoff", async () => {
      mockEffectiveAt.mockResolvedValue("2026-12-01T00:00:00.000Z");
      rows([
        {
          agentId: "a1",
          name: "A1",
          createdAt: "2026-10-26T00:00:00Z",
          ...BOUND,
        },
      ]);
      expect(await runWith(defn("a1"))).toEqual([]);
    });

    test("needs approval when it was created after the cutoff", async () => {
      mockEffectiveAt.mockResolvedValue("2026-12-01T00:00:00.000Z");
      rows([
        {
          agentId: "a1",
          name: "A1",
          createdAt: "2026-12-05T00:00:00Z",
          ...BOUND,
        },
      ]);
      expect(await runWith(defn("a1"))).toEqual([
        { agentId: "a1", name: "A1", needs: ["approval"] },
      ]);
    });

    test("needs approval when there is no usable cutoff", async () => {
      mockEffectiveAt.mockResolvedValue(null);
      rows([
        {
          agentId: "a1",
          name: "A1",
          createdAt: "2026-10-26T00:00:00Z",
          ...BOUND,
        },
      ]);
      expect(await runWith(defn("a1"))).toEqual([
        { agentId: "a1", name: "A1", needs: ["approval"] },
      ]);
    });

    test("needs approval when createdAt is absent", async () => {
      mockEffectiveAt.mockResolvedValue("2026-12-01T00:00:00.000Z");
      rows([{ agentId: "a1", name: "A1", ...BOUND }]);
      expect(await runWith(defn("a1"))).toEqual([
        { agentId: "a1", name: "A1", needs: ["approval"] },
      ]);
    });
  });

  describe("a seeded agent's name-keyed thin pointer (arbiter/seedConfig/index.py)", () => {
    // The seeder writes two rows for a seeded agent: the canonical row (id =
    // the record id) with the code binding, and a pointer (id = the name)
    // with `_canonicalRecordId`, `registryStatus`, no name and no binding.
    // The worker follows the pointer before it tests the binding
    // (workerWrapper/index.py load_config_from_dynamodb).
    const pointer = (status: string, extra: Record<string, unknown> = {}) => ({
      agentId: "demo-echo-agent",
      _canonicalRecordId: "rec-1",
      registryStatus: status,
      registryRecordId: "rec-1",
      ...extra,
    });
    const canonical = (extra: Record<string, unknown> = {}) => ({
      agentId: "rec-1",
      name: "demo-echo-agent",
      registryStatus: "APPROVED",
      ...BOUND,
      ...extra,
    });
    // The mock answers by the keys asked for, as the table does.
    function table(items: Array<Record<string, unknown>>): void {
      ddbMock.on(BatchGetCommand).callsFake((input) => {
        const asked = (
          input.RequestItems[TABLE].Keys as Array<{ agentId: string }>
        ).map((k) => k.agentId);
        return {
          Responses: {
            [TABLE]: items.filter((i) => asked.includes(i.agentId as string)),
          },
        };
      });
    }

    test("a pointer whose canonical row is bound and APPROVED is not listed", async () => {
      table([pointer("APPROVED"), canonical()]);
      expect(await runWith(defn("demo-echo-agent"))).toEqual([]);
    });

    test("a pointer whose canonical row has no codeKey needs code, named by the pointer's id", async () => {
      table([pointer("APPROVED"), canonical({ codeKey: undefined })]);
      expect(await runWith(defn("demo-echo-agent"))).toEqual([
        {
          agentId: "demo-echo-agent",
          name: "demo-echo-agent",
          needs: ["code"],
        },
      ]);
    });

    test("a pointer whose canonical row has no codeSha256 needs code", async () => {
      table([pointer("APPROVED"), canonical({ codeSha256: "" })]);
      expect(await runWith(defn("demo-echo-agent"))).toEqual([
        {
          agentId: "demo-echo-agent",
          name: "demo-echo-agent",
          needs: ["code"],
        },
      ]);
    });

    test("the pointer's own registryStatus decides approval, as the dispatch gate reads it", async () => {
      table([pointer("APPROVED"), canonical({ registryStatus: "DRAFT" })]);
      expect(await runWith(defn("demo-echo-agent"))).toEqual([]);
      table([pointer("DRAFT"), canonical({ registryStatus: "APPROVED" })]);
      expect(await runWith(defn("demo-echo-agent"))).toEqual([
        {
          agentId: "demo-echo-agent",
          name: "demo-echo-agent",
          needs: ["approval"],
        },
      ]);
    });

    test("a pointer whose canonical row is missing is not listed for code (the worker raises KeyError)", async () => {
      table([pointer("APPROVED")]);
      expect(await runWith(defn("demo-echo-agent"))).toEqual([]);
    });

    test("a pointer whose canonical row is missing is still listed for approval under strict", async () => {
      table([pointer("DRAFT")]);
      expect(await runWith(defn("demo-echo-agent"))).toEqual([
        {
          agentId: "demo-echo-agent",
          name: "demo-echo-agent",
          needs: ["approval"],
        },
      ]);
    });

    test("a row with its own binding is not followed", async () => {
      table([pointer("APPROVED", BOUND)]);
      await runWith(defn("demo-echo-agent"));
      expect(ddbMock.commandCalls(BatchGetCommand)).toHaveLength(1);
    });

    test("the second read asks for the canonical ids once and projects only the binding", async () => {
      table([
        pointer("APPROVED"),
        canonical(),
        { ...pointer("APPROVED"), agentId: "demo-router-agent" },
      ]);
      await runWith(defn("demo-echo-agent", "demo-router-agent"));
      const calls = ddbMock.commandCalls(BatchGetCommand);
      expect(calls).toHaveLength(2);
      const second = calls[1].args[0].input.RequestItems![TABLE];
      expect(second.Keys).toEqual([{ agentId: "rec-1" }]);
      expect(second.ProjectionExpression).toBe("agentId, codeKey, codeSha256");
      expect(second.ExpressionAttributeNames).toBeUndefined();
    });

    test("the second read is chunked at 100 keys and retries unprocessed keys", async () => {
      const ids = Array.from({ length: 101 }, (_, i) => `ptr${i}`);
      const items = ids.flatMap((id, i) => [
        {
          agentId: id,
          _canonicalRecordId: `rec${i}`,
          registryStatus: "APPROVED",
        },
        { agentId: `rec${i}`, ...BOUND },
      ]);
      ddbMock.on(BatchGetCommand).callsFake((input) => {
        const keys = input.RequestItems[TABLE].Keys as Array<{
          agentId: string;
        }>;
        const found = items.filter((i) =>
          keys.some((k) => k.agentId === i.agentId),
        );
        // Leave the last canonical key of any second-read chunk unprocessed once.
        const isSecond = keys.every((k) => k.agentId.startsWith("rec"));
        if (isSecond && !(globalThis as { __left?: boolean }).__left) {
          (globalThis as { __left?: boolean }).__left = true;
          const last = keys[keys.length - 1];
          return {
            Responses: {
              [TABLE]: found.filter((i) => i.agentId !== last.agentId),
            },
            UnprocessedKeys: { [TABLE]: { Keys: [last] } },
          };
        }
        return { Responses: { [TABLE]: found } };
      });
      try {
        expect(await runWith(defn(...ids))).toEqual([]);
        // 2 chunks of pointers, 2 chunks of canonical ids, 1 retry.
        expect(ddbMock.commandCalls(BatchGetCommand)).toHaveLength(5);
      } finally {
        delete (globalThis as { __left?: boolean }).__left;
      }
    });

    test("a failed second read is logged and lists nothing for code", async () => {
      ddbMock
        .on(BatchGetCommand)
        .resolvesOnce({ Responses: { [TABLE]: [pointer("APPROVED")] } })
        .rejects(new Error("AccessDenied"));
      expect(await runWith(defn("demo-echo-agent"))).toEqual([]);
      expect(error).toHaveBeenCalled();
    });
  });

  test("lists each agent once even when several nodes use it, in node order", async () => {
    rows([
      { agentId: "a1", name: "A1", registryStatus: "APPROVED" },
      { agentId: "a2", name: "A2", registryStatus: "APPROVED" },
    ]);
    const found = await runWith(defn("a2", "a1", "a2"));
    expect(found.map((f) => f.agentId)).toEqual(["a2", "a1"]);
  });

  test("falls back to the agentId when the row has no name", async () => {
    rows([{ agentId: "a1", registryStatus: "APPROVED" }]);
    expect(await runWith(defn("a1"))).toEqual([
      { agentId: "a1", name: "a1", needs: ["code"] },
    ]);
  });

  test("reads only the projected attributes with the name aliased", async () => {
    rows([{ agentId: "a1", name: "A1", registryStatus: "APPROVED", ...BOUND }]);
    await runWith(defn("a1"));
    const input = ddbMock.commandCalls(BatchGetCommand)[0].args[0].input;
    const req = input.RequestItems![TABLE];
    expect(req.Keys).toEqual([{ agentId: "a1" }]);
    expect(req.ExpressionAttributeNames).toEqual({
      "#n": "name",
      "#c": "_canonicalRecordId",
    });
    // DynamoDB returns a key attribute only when the projection names it.
    expect(req.ProjectionExpression).toBe(
      "agentId, #n, registryStatus, codeKey, codeSha256, createdAt, #c",
    );
    expect([...AGENT_PREFLIGHT_READ_ATTRIBUTES].sort()).toEqual(
      [
        "name",
        "registryStatus",
        "codeKey",
        "codeSha256",
        "createdAt",
        "_canonicalRecordId",
      ].sort(),
    );
  });

  test("chunks the BatchGet at 100 keys", async () => {
    const ids = Array.from({ length: 101 }, (_, i) => `a${i}`);
    rows([]);
    await runWith(defn(...ids));
    expect(ddbMock.commandCalls(BatchGetCommand)).toHaveLength(2);
  });

  test("retries unprocessed keys", async () => {
    ddbMock
      .on(BatchGetCommand)
      .resolvesOnce({
        Responses: {
          [TABLE]: [{ agentId: "a1", name: "A1", registryStatus: "APPROVED" }],
        },
        UnprocessedKeys: { [TABLE]: { Keys: [{ agentId: "a2" }] } },
      })
      .resolvesOnce({
        Responses: {
          [TABLE]: [{ agentId: "a2", name: "A2", registryStatus: "APPROVED" }],
        },
      });
    const found = await runWith(defn("a1", "a2"));
    expect(found.map((f) => f.agentId)).toEqual(["a1", "a2"]);
    expect(ddbMock.commandCalls(BatchGetCommand)).toHaveLength(2);
  });

  test("nodes without an agentId, and agents without a row, are not listed", async () => {
    rows([{ agentId: "a1", name: "A1", registryStatus: "APPROVED", ...BOUND }]);
    expect(await runWith(defn("a1", undefined, "gone"))).toEqual([]);
  });

  test("a malformed definition reads nothing and lists nothing", async () => {
    expect(await runWith("{not json")).toEqual([]);
    expect(ddbMock.commandCalls(BatchGetCommand)).toHaveLength(0);
  });

  test("a read failure is logged and lists nothing (the worker stays the fail-closed authority)", async () => {
    ddbMock.on(BatchGetCommand).rejects(new Error("AccessDenied"));
    expect(await runWith(defn("a1"))).toEqual([]);
    expect(error).toHaveBeenCalled();
  });

  test("a governance read failure is logged and does not hide a missing code binding", async () => {
    mockMode.mockRejectedValue(new Error("ssm down"));
    rows([{ agentId: "a1", name: "A1", registryStatus: "DRAFT" }]);
    expect(await runWith(defn("a1"))).toEqual([
      { agentId: "a1", name: "A1", needs: ["code"] },
    ]);
    expect(error).toHaveBeenCalled();
  });

  test("an unset AGENT_CONFIG_TABLE reads nothing and lists nothing", async () => {
    delete process.env.AGENT_CONFIG_TABLE;
    expect(await runWith(defn("a1"))).toEqual([]);
    expect(ddbMock.commandCalls(BatchGetCommand)).toHaveLength(0);
  });
});

describe("describeUnrunnableAgents", () => {
  test("names each agent with what it needs and says what to do", () => {
    const text = describeUnrunnableAgents([
      { agentId: "a1", name: "turnaround-monitor-agent", needs: ["code"] },
      {
        agentId: "a2",
        name: "claim_lodgement_normaliser_agent",
        needs: ["approval"],
      },
      { agentId: "a3", name: "arbiter-agent", needs: ["code", "approval"] },
    ]);
    expect(text).toContain("3 agents of this workflow cannot run");
    expect(text).toContain("turnaround-monitor-agent (needs code)");
    expect(text).toContain("claim_lodgement_normaliser_agent (needs approval)");
    expect(text).toContain("arbiter-agent (needs code and approval)");
    expect(text).toContain("Code tab");
    expect(text).toContain("submit");
    expect(text).toContain("start");
  });

  test("a single agent reads in the singular", () => {
    const text = describeUnrunnableAgents([
      { agentId: "a1", name: "solo", needs: ["code"] },
    ]);
    expect(text).toContain("1 agent of this workflow cannot run");
  });

  test("mentions only the fix an agent needs", () => {
    const codeOnly = describeUnrunnableAgents([
      { agentId: "a1", name: "solo", needs: ["code"] },
    ]);
    expect(codeOnly).toContain("Code tab");
    const approvalOnly = describeUnrunnableAgents([
      { agentId: "a1", name: "solo", needs: ["approval"] },
    ]);
    expect(approvalOnly).not.toContain("Code tab");
    expect(approvalOnly).toContain("approv");
  });

  test("caps the list and counts the rest", () => {
    const many = Array.from({ length: 25 }, (_, i) => ({
      agentId: `a${i}`,
      name: `agent-${i}`,
      needs: ["code" as const],
    }));
    const text = describeUnrunnableAgents(many);
    expect(text).toContain("25 agents of this workflow cannot run");
    expect(text).toContain("agent-9 ");
    expect(text).not.toContain("agent-20");
    expect(text).toContain("and 15 more");
  });
});
