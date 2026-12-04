/**
 * CIT-580 — standalone worker spend must not land under ORG#UNKNOWN.
 *
 * The worker now stamps `orgId` on its task.completion event. Events from
 * before that change (and any worker that cannot resolve an org) carry none,
 * so the writer resolves the org from the agent row named by the event before
 * it falls back to ORG#UNKNOWN, and emits a metric when that fallback fails.
 */
import {
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
} from "@aws-sdk/lib-dynamodb";
import { mockClient } from "aws-sdk-client-mock";
import type { EventBridgeEvent } from "aws-lambda";

process.env.COST_LEDGER_TABLE = "citadel-cost-ledger-test";
process.env.MODEL_CATALOG_TABLE = "citadel-model-catalog-test";
process.env.AGENT_CONFIG_TABLE = "citadel-agent-config-test";

jest.mock("aws-xray-sdk-core", () => ({
  getSegment: jest.fn().mockReturnValue(undefined),
  setContextMissingStrategy: jest.fn(),
  captureAWSv3Client: jest.fn((c: unknown) => c),
}));

const emitMetricsMock = jest.fn();
jest.mock("../../utils/emf", () => ({
  emitMetrics: (...args: unknown[]) => emitMetricsMock(...args),
}));

import { handler, IncomingDetail, _testInternals } from "../cost-ledger-writer";
import {
  METRIC_COST_LEDGER_ORG_UNRESOLVED,
  METRIC_NAMESPACE_BACKEND,
  UNIT_COUNT,
} from "../../utils/metrics-constants";

type IncomingEvent = EventBridgeEvent<string, IncomingDetail>;

const ddbMock = mockClient(DynamoDBDocumentClient);

const AGENT_TABLE = "citadel-agent-config-test";

const USAGE = {
  modelId: "anthropic.claude-sonnet-5",
  inputTokens: 100,
  outputTokens: 50,
  latencyMs: 250,
  callIndex: 0,
  capturedAt: "2026-12-01T00:00:00.000Z",
  source: "worker",
};

/** A worker task.completion Detail as post_task_complete publishes it. */
function workerEvent(detail: Record<string, unknown> = {}): IncomingEvent {
  return {
    id: "evt-org-1",
    source: "task.completion",
    "detail-type": "task.completion",
    detail: {
      orchestration_id: "orch-1",
      agent_use_id: "use-1",
      node: "agent-A",
      usage: [USAGE],
      ...detail,
    },
  } as unknown as IncomingEvent;
}

function agentTableGets() {
  return ddbMock
    .commandCalls(GetCommand)
    .filter((c) => c.args[0].input.TableName === AGENT_TABLE);
}

function putItems(): Record<string, unknown>[] {
  return ddbMock
    .commandCalls(PutCommand)
    .map((c) => c.args[0].input.Item as Record<string, unknown>);
}

function unresolvedMetricCalls() {
  return emitMetricsMock.mock.calls.filter((args) =>
    (args[0] as { metrics: { name: string }[] }).metrics.some(
      (m) => m.name === METRIC_COST_LEDGER_ORG_UNRESOLVED,
    ),
  );
}

describe("cost-ledger-writer: task.completion org resolution (CIT-580)", () => {
  let warnSpy: jest.SpyInstance;

  beforeEach(() => {
    ddbMock.reset();
    ddbMock.onAnyCommand().resolves({});
    emitMetricsMock.mockReset();
    process.env.AGENT_CONFIG_TABLE = AGENT_TABLE;
    _testInternals.resetAgentTagState();
    warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});
  });

  afterEach(() => {
    warnSpy.mockRestore();
  });

  it("uses the orgId on the event and does not look anything up", async () => {
    await handler(workerEvent({ orgId: "org-1" }));

    expect(putItems()[0].PK).toBe("ORG#org-1");
    expect(agentTableGets()).toHaveLength(0);
    expect(unresolvedMetricCalls()).toHaveLength(0);
  });

  it("resolves the org from the agent row named by `node` when the event has none", async () => {
    ddbMock
      .on(GetCommand, { TableName: AGENT_TABLE })
      .resolves({ Item: { agentId: "agent-A", orgId: "org-9" } });

    await handler(workerEvent());

    const item = putItems()[0];
    expect(item.PK).toBe("ORG#org-9");
    expect(item.orgId).toBe("org-9");
    expect(agentTableGets()[0].args[0].input.Key).toEqual({
      agentId: "agent-A",
    });
    expect(unresolvedMetricCalls()).toHaveLength(0);
  });

  it("prefers detail.agentId over `node` for the agent lookup", async () => {
    ddbMock
      .on(GetCommand, { TableName: AGENT_TABLE })
      .callsFake((input: { Key: { agentId: string; orgId?: string } }) =>
        input.Key.agentId === "agent-X" && input.Key.orgId === undefined
          ? { Item: { agentId: "agent-X", orgId: "org-x" } }
          : {},
      );

    await handler(workerEvent({ agentId: "agent-X" }));

    expect(putItems()[0].PK).toBe("ORG#org-x");
  });

  it("looks the agent up once for an event with several usage records", async () => {
    ddbMock
      .on(GetCommand, { TableName: AGENT_TABLE })
      .resolves({ Item: { agentId: "agent-A", orgId: "org-9" } });

    await handler(
      workerEvent({
        usage: [USAGE, { ...USAGE, callIndex: 1 }, { ...USAGE, callIndex: 2 }],
      }),
    );

    expect(putItems().map((i) => i.PK)).toEqual([
      "ORG#org-9",
      "ORG#org-9",
      "ORG#org-9",
    ]);
    expect(agentTableGets()).toHaveLength(1);
  });

  it("writes ORG#UNKNOWN and emits the metric when the agent row does not exist", async () => {
    await handler(workerEvent());

    expect(putItems()[0].PK).toBe("ORG#UNKNOWN");
    expect(unresolvedMetricCalls()).toHaveLength(1);
  });

  it("emits the metric as a Count in the backend namespace", async () => {
    await handler(workerEvent());

    expect(emitMetricsMock).toHaveBeenCalledWith(
      expect.objectContaining({
        namespace: METRIC_NAMESPACE_BACKEND,
        metrics: [
          {
            name: METRIC_COST_LEDGER_ORG_UNRESOLVED,
            value: 1,
            unit: UNIT_COUNT,
          },
        ],
      }),
    );
  });

  it("emits the metric once per event, not once per usage record", async () => {
    await handler(workerEvent({ usage: [USAGE, { ...USAGE, callIndex: 1 }] }));

    expect(putItems()).toHaveLength(2);
    expect(unresolvedMetricCalls()).toHaveLength(1);
  });

  it.each(["All Organizations", "", undefined, 7])(
    "does not adopt the agent row org %p (platform sentinel or malformed)",
    async (rowOrg) => {
      ddbMock
        .on(GetCommand, { TableName: AGENT_TABLE })
        .resolves({ Item: { agentId: "agent-A", orgId: rowOrg } });

      await handler(workerEvent());

      expect(putItems()[0].PK).toBe("ORG#UNKNOWN");
      expect(unresolvedMetricCalls()).toHaveLength(1);
    },
  );

  it("still writes the row, under ORG#UNKNOWN, when the agent lookup throws", async () => {
    ddbMock
      .on(GetCommand, { TableName: AGENT_TABLE })
      .rejects(new Error("throttled"));

    await handler(workerEvent());

    expect(putItems()).toHaveLength(1);
    expect(putItems()[0].PK).toBe("ORG#UNKNOWN");
    expect(unresolvedMetricCalls()).toHaveLength(1);
  });

  it("falls back to ORG#UNKNOWN with the metric when AGENT_CONFIG_TABLE is unset", async () => {
    delete process.env.AGENT_CONFIG_TABLE;

    await handler(workerEvent());

    expect(putItems()[0].PK).toBe("ORG#UNKNOWN");
    expect(unresolvedMetricCalls()).toHaveLength(1);
  });

  it("falls back to ORG#UNKNOWN with the metric when the event names no agent", async () => {
    await handler(workerEvent({ node: undefined }));

    expect(putItems()[0].PK).toBe("ORG#UNKNOWN");
    expect(agentTableGets()).toHaveLength(0);
    expect(unresolvedMetricCalls()).toHaveLength(1);
  });

  it("logs a warning that names the event and the agent when the fallback fails", async () => {
    await handler(workerEvent());

    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining("task.completion org unresolved"),
      expect.objectContaining({ eventId: "evt-org-1", agentId: "agent-A" }),
    );
  });

  it("does not resolve an org for a workflow-correlated event, which stays dropped", async () => {
    await handler(workerEvent({ workflowExecutionId: "exec-1", nodeId: "n1" }));

    expect(putItems()).toHaveLength(0);
    expect(agentTableGets()).toHaveLength(0);
    expect(unresolvedMetricCalls()).toHaveLength(0);
  });

  it("does not emit the metric when the event carries no usage to write", async () => {
    await handler(workerEvent({ usage: [] }));

    expect(putItems()).toHaveLength(0);
    expect(agentTableGets()).toHaveLength(0);
    expect(unresolvedMetricCalls()).toHaveLength(0);
  });
});
