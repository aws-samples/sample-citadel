/**
 * Literal-value pin tests for backend/src/utils/metrics-constants.ts.
 *
 * The downstream dashboards story depends on these exact strings — a rename
 * here is a breaking change for that story, so every literal is pinned by an
 * explicit equality assertion.
 */
import {
  METRIC_NAMESPACE,
  METRIC_NODE_COLD_START,
  METRIC_NODE_DURATION_MS,
  METRIC_NODE_FAILURE,
  METRIC_NODE_QUEUE_WAIT_MS,
  UNIT_MILLISECONDS,
  UNIT_COUNT,
  DIMENSION_WORKFLOW_ID,
  DIMENSION_AGENT_ID,
  DIMENSION_ENVIRONMENT,
  METRIC_NAMESPACE_RECONCILER,
  METRIC_APPS_META_IN_SYNC,
  METRIC_APPS_META_ORPHAN,
  METRIC_APPS_META_REFUSED,
  METRIC_APPS_META_ERRORS,
  METRIC_APPS_META_SKIPPED_NON_APP,
  METRIC_PROJECTION_ORPHAN_AGENTS,
  METRIC_PROJECTION_ORPHAN_TOOLS,
  METRIC_PROJECTION_ORPHAN_DELETED,
  METRIC_PROJECTION_ORPHAN_REFUSED,
  METRIC_PROJECTION_SWEEP_ERRORS,
  METRIC_COST_LEDGER_ORG_UNRESOLVED,
  METRIC_PROJECT_PHASE_GATE_WOULD_BLOCK,
  DIMENSION_GATE,
  METRIC_NAMESPACE_BACKEND,
} from "../metrics-constants";

describe("metrics-constants — literal contract", () => {
  test("namespace matches the Python arbiter tier's shared namespace", () => {
    expect(METRIC_NAMESPACE).toBe("Citadel/Workflows");
  });

  test("metric names are pinned", () => {
    expect(METRIC_NODE_COLD_START).toBe("NodeColdStart");
  });

  test("node duration/failure/queue-wait metric names match the Python arbiter tier's pinned values (arbiter/common/metrics_constants.py)", () => {
    expect(METRIC_NODE_DURATION_MS).toBe("NodeDurationMs");
    expect(METRIC_NODE_FAILURE).toBe("NodeFailure");
    expect(METRIC_NODE_QUEUE_WAIT_MS).toBe("NodeQueueWaitMs");
  });

  test("units are pinned", () => {
    expect(UNIT_MILLISECONDS).toBe("Milliseconds");
    expect(UNIT_COUNT).toBe("Count");
  });

  test("dimension keys are pinned", () => {
    expect(DIMENSION_WORKFLOW_ID).toBe("WorkflowId");
    expect(DIMENSION_AGENT_ID).toBe("AgentId");
  });

  test("apps-meta reconciler namespace, metric names and dimension are pinned", () => {
    expect(METRIC_NAMESPACE_RECONCILER).toBe("Citadel/Reconciler");
    expect(METRIC_APPS_META_IN_SYNC).toBe("InSync");
    expect(METRIC_APPS_META_ORPHAN).toBe("Orphan");
    expect(METRIC_APPS_META_REFUSED).toBe("Refused");
    expect(METRIC_APPS_META_ERRORS).toBe("Errors");
    expect(METRIC_APPS_META_SKIPPED_NON_APP).toBe("SkippedNonApp");
    expect(DIMENSION_ENVIRONMENT).toBe("Environment");
  });

  test("projection orphan sweep metric names are pinned and distinct from the apps-meta names", () => {
    expect(METRIC_PROJECTION_ORPHAN_AGENTS).toBe("ProjectionOrphanAgents");
    expect(METRIC_PROJECTION_ORPHAN_TOOLS).toBe("ProjectionOrphanTools");
    expect(METRIC_PROJECTION_ORPHAN_DELETED).toBe("ProjectionOrphanDeleted");
    expect(METRIC_PROJECTION_ORPHAN_REFUSED).toBe("ProjectionOrphanRefused");
    expect(METRIC_PROJECTION_SWEEP_ERRORS).toBe("ProjectionSweepErrors");
  });
});

describe("metrics-constants — cost-ledger org resolution (CIT-580)", () => {
  test("the unresolved-org counter is pinned and lives in the backend namespace", () => {
    expect(METRIC_COST_LEDGER_ORG_UNRESOLVED).toBe("CostLedgerOrgUnresolved");
    expect(METRIC_NAMESPACE_BACKEND).toBe("Citadel/Backend");
  });
});

describe("metrics-constants — project phase gates (CIT-623)", () => {
  test("the would-block metric and the Gate dimension are pinned", () => {
    expect(METRIC_PROJECT_PHASE_GATE_WOULD_BLOCK).toBe(
      "ProjectPhaseGateWouldBlock",
    );
    expect(DIMENSION_GATE).toBe("Gate");
  });
});
