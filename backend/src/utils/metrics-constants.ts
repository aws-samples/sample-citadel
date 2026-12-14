/**
 * Shared CloudWatch metric constants for the TypeScript backend tier.
 *
 * Single source of truth for metric names, units, and dimension keys that
 * TypeScript Lambda resolvers emit for per-node/per-invocation telemetry. A
 * downstream dashboards story consumes these names/dimensions directly, so
 * they are a CONTRACT — changing a literal value here is a breaking change
 * for that story. Pinned by literal-value tests in
 * `backend/src/utils/__tests__/metrics-constants.test.ts`.
 *
 * Namespace: `Citadel/Workflows`, mirroring the Python arbiter tier's
 * `arbiter/common/metrics_constants.py` (same namespace both languages
 * write into — a downstream dashboard/alarm should not care which runtime
 * emitted a given `NodeColdStart` datapoint).
 *
 * Dimensions are intentionally low-cardinality (WorkflowId, AgentId) —
 * never executionId/nodeId, matching the Python tier's convention.
 */

export const METRIC_NAMESPACE = "Citadel/Workflows";

/** Agent/Lambda cold start: emitted once per container lifetime via a
 * module-scope flag flipped on first invocation. */
export const METRIC_NODE_COLD_START = "NodeColdStart";

/**
 * Node duration (Milliseconds), emitted on node completion. Mirrors the
 * Python arbiter tier's `METRIC_NODE_DURATION_MS` in
 * `arbiter/common/metrics_constants.py` — added here for the dashboards
 * story (decision ab73ae1b), which needs it from the TS/CDK side.
 */
export const METRIC_NODE_DURATION_MS = "NodeDurationMs";

/**
 * Terminal (non-retryable) node failure (Count). Mirrors the Python
 * arbiter tier's `METRIC_NODE_FAILURE`. Added here for the dashboards
 * story (decision ab73ae1b).
 */
export const METRIC_NODE_FAILURE = "NodeFailure";

/**
 * Dispatch -> worker-start queue wait (Milliseconds). Mirrors the Python
 * arbiter tier's `METRIC_NODE_QUEUE_WAIT_MS`. Added here for the
 * dashboards story (decision ab73ae1b).
 */
export const METRIC_NODE_QUEUE_WAIT_MS = "NodeQueueWaitMs";

/**
 * Runtime backstop metric (Count) for the runId silent-regression guard
 * (Pass 1, decision f1cbd5ef): emitted WARN-level whenever a finding or
 * dispatch is written runId-absent. Observability only — never gates
 * dispatch or a fail-closed write. Mirrors the Python arbiter tier's
 * `METRIC_UNSTAMPED_DISPATCH` in `arbiter/common/metrics_constants.py`.
 * Pinned per the "do NOT retype metric names" lesson — always import this
 * constant at the emission call site, never hand-type the string literal.
 */
export const METRIC_UNSTAMPED_DISPATCH = "UnstampedDispatch";

export const UNIT_MILLISECONDS = "Milliseconds";
export const UNIT_COUNT = "Count";

// ── Release-aware dispatch (this story) ─────────────────────────────────
// Mirrors the Python arbiter tier's METRIC_RELEASE_DISPATCH_EVALUATED /
// METRIC_RELEASE_DISPATCH_WOULD_BLOCK / METRIC_RELEASE_DISPATCH_REFUSED in
// arbiter/common/metrics_constants.py. TypeScript resolvers do not emit
// these today (the release-aware dispatch gate lives entirely in the
// Python arbiter tier); declared here so a future TS-side emitter (or a
// cross-language dashboard) references the same literal rather than
// hand-typing it, mirroring every other metric name in this file.
export const METRIC_RELEASE_DISPATCH_EVALUATED = "ReleaseDispatchEvaluated";
export const METRIC_RELEASE_DISPATCH_WOULD_BLOCK = "ReleaseDispatchWouldBlock";
export const METRIC_RELEASE_DISPATCH_REFUSED = "ReleaseDispatchRefused";
export const DIMENSION_RELEASE_MODE = "ReleaseDispatchMode";
export const DIMENSION_RELEASE_OUTCOME = "ReleaseDispatchOutcome";

// ── Project phase gates (CIT-623) ───────────────────────────────────────
// Emitted by the C3/C7/C10 gates in lambda/project-resolver.ts when the
// effective mode is shadow and a non-grandfathered project lacks the
// required artefact (the transition is allowed). Dimensions: Gate, Mode.
export const METRIC_PROJECT_PHASE_GATE_WOULD_BLOCK =
  "ProjectPhaseGateWouldBlock";
export const DIMENSION_GATE = "Gate";

// ── Canary arm assignment (attribution-only, decision D2) ───────────────
// Per-dispatch counter of which arm a stickiness key resolved to, so the
// canary split can be measured. Dimensioned ONLY by low-cardinality keys:
// WorkflowId (existing) × ReleaseArm (stable|candidate). releaseId is
// high-cardinality and MUST NOT be a CloudWatch dimension (it lives on the
// usage row / cost ledger / findings instead) — same rule the module
// docstring states for executionId/nodeId. Mirrored in the Python arbiter
// tier's arbiter/common/metrics_constants.py.
export const METRIC_CANARY_ASSIGNMENT = "CanaryAssignment";
export const DIMENSION_RELEASE_ARM = "ReleaseArm";

export const DIMENSION_WORKFLOW_ID = "WorkflowId";
export const DIMENSION_AGENT_ID = "AgentId";

/**
 * Chatter-publisher refusal counter (Count): emitted whenever
 * chatter-publisher.ts refuses to publish an EventBridge event because
 * detail.orgId is missing. The refusal itself was downgraded from ERROR to
 * WARN (observability-only, not a governance-critical failure) so this
 * metric is the measurable signal dashboards/alarms should watch instead
 * of grepping ERROR logs. Pinned per the "do NOT retype metric names"
 * lesson — always import this constant at the emission call site.
 */
export const METRIC_CHATTER_ORG_ID_MISSING = "ChatterOrgIdMissing";

/**
 * Backend best-effort read degradation counter (Count). Emitted when a
 * best-effort aggregation (recent-activity panels, eval sampling config)
 * swallows an SDK/IAM error and returns a degraded value, so AccessDenied or
 * Throttling shows up as a measurable signal instead of looking like "no
 * data". Dimensioned by the (low-cardinality, fixed) read `Source`.
 */
export const METRIC_NAMESPACE_BACKEND = "Citadel/Backend";
export const METRIC_BEST_EFFORT_READ_FAILED = "BestEffortReadFailed";
export const DIMENSION_SOURCE = "Source";

/**
 * Cost-ledger org-resolution failure (Count, namespace
 * `METRIC_NAMESPACE_BACKEND`, dimensioned by Environment). Emitted once per
 * `task.completion` event that carried no `orgId` AND whose agent-row lookup
 * also failed to yield a tenant org, so its spend is written under
 * `ORG#UNKNOWN` (CIT-580). A non-zero value means spend is going unattributed
 * to any customer.
 */
export const METRIC_COST_LEDGER_ORG_UNRESOLVED = "CostLedgerOrgUnresolved";

/**
 * Environment dimension shared by the scheduled-reconciler metrics. Low
 * cardinality (one value per deployment), matching the Citadel/CostReconciler
 * metrics.
 */
export const DIMENSION_ENVIRONMENT = "Environment";

// ── Apps-meta reconciler (scheduled, every 6 hours) ─────────────────────
// Per-run counts published by publishAppsMetaReconcilerMetrics
// (src/utils/reconciler-metrics.ts) and read by the
// citadel-apps-meta-reconciler alarm in lib/telemetry-stack.ts. All are
// Count, dimensioned by Environment only. Import these constants at both
// the emission and the alarm site; never retype the strings.
export const METRIC_NAMESPACE_RECONCILER = "Citadel/Reconciler";
export const METRIC_APPS_META_IN_SYNC = "InSync";
export const METRIC_APPS_META_ORPHAN = "Orphan";
export const METRIC_APPS_META_REFUSED = "Refused";
export const METRIC_APPS_META_ERRORS = "Errors";
export const METRIC_APPS_META_SKIPPED_NON_APP = "SkippedNonApp";

// ── Projection orphan sweep (runs inside the scheduled reconciler) ───────
// Per-run counts published by publishProjectionOrphanMetrics
// (src/utils/reconciler-metrics.ts), Count, dimensioned by Environment only,
// in the same Citadel/Reconciler namespace. Orphans are agents-table and
// tools-table projection rows whose registry record no longer exists.
export const METRIC_PROJECTION_ORPHAN_AGENTS = "ProjectionOrphanAgents";
export const METRIC_PROJECTION_ORPHAN_TOOLS = "ProjectionOrphanTools";
export const METRIC_PROJECTION_ORPHAN_DELETED = "ProjectionOrphanDeleted";
export const METRIC_PROJECTION_ORPHAN_REFUSED = "ProjectionOrphanRefused";
export const METRIC_PROJECTION_SWEEP_ERRORS = "ProjectionSweepErrors";

// ── Provisioner role sweeper (scheduled, hourly) ─────────────────────────
// Per-run counts published by the provisioner-role-sweeper handler
// (src/lambda/provisioner-role-sweeper-handler.ts), Count, dimensioned by
// Environment only, in the same Citadel/Reconciler namespace. The
// citadel-provisioner-role-sweeper alarm in lib/backend-stack.ts reads the
// errors metric. Import these at both the emission and the alarm site.
export const METRIC_PROVISIONER_ROLES_SWEPT = "ProvisionerRolesSwept";
export const METRIC_PROVISIONER_SWEEP_ERRORS = "ProvisionerRoleSweepErrors";

// ── Post-deploy smoke result (published by deploy.sh) ────────────────────
// deploy.sh publishes one datapoint after every post-deploy smoke that ran:
// 1 for a failed smoke, 0 for a passed one (Count, dimensioned by
// Environment only). The citadel-deploy-smoke-failed alarm in
// lib/telemetry-stack.ts reads it. deploy.sh is bash and cannot import these:
// test/telemetry-stack-deploy-smoke-alarm.test.ts fails when the strings in
// deploy.sh and here differ.
export const METRIC_NAMESPACE_DEPLOY = "Citadel/Deploy";
export const METRIC_DEPLOY_SMOKE_FAILED = "SmokeFailed";

// ── Platform-admin cross-organisation audit (CIT-657) ────────────────────
// Emitted by utils/platform-admin-audit.ts (Count) with dimension sets
// [Site, Access] and [Access]. The citadel-platform-admin-cross-org-write
// alarm in lib/telemetry-stack.ts reads the Access-only set with
// Access=write. Import these at both the emission and the alarm site.
export const METRIC_NAMESPACE_AUTHZ = "Citadel/Authz";
export const METRIC_PLATFORM_ADMIN_CROSS_ORG_ACCESS =
  "PlatformAdminCrossOrgAccess";
export const DIMENSION_ACCESS = "Access";
export const DIMENSION_SITE = "Site";
// Emitted by utils/platform-admin-audit.ts (Count, dimension Site) when a
// platform-admin write on another organisation's row is allowed only because
// the role-gate mode is shadow or permissive (CIT-657 PR 4). Zero of these
// over a soak window means strict refuses nothing that is in use.
export const METRIC_PLATFORM_ADMIN_WRITE_WOULD_BLOCK =
  "PlatformAdminWriteWouldBlock";
// The same for a platform-admin read of another organisation's tenant content
// (conversations, documents, report links, transcripts, chatter, traces;
// CIT-657 PR 7). No alarm reads it: it is the soak signal for flipping the
// role gate to strict.
export const METRIC_PLATFORM_ADMIN_CONTENT_READ_WOULD_BLOCK =
  "PlatformAdminContentReadWouldBlock";

// ── Separation of duties (CIT-697) ───────────────────────────────────────
// Emitted by utils/separation-of-duties.ts in METRIC_NAMESPACE_AUTHZ (Count).
// WouldBlock: a self-approval that proceeded because the mode is shadow or
// permissive, under the dimension sets [Path] and []; the
// citadel-separation-of-duties-would-block alarm in lib/telemetry-stack.ts
// reads the dimension-less set. Refused: a self-approval strict refused,
// dimension [Path]; no alarm, it is the evidence a refusal happened.
// ModeUnresolved: the mode parameter could not be read and reads strict,
// dimension Reason (utils/separation-of-duties-mode.ts). Import these at both
// the emission and the alarm site.
export const METRIC_SEPARATION_OF_DUTIES_WOULD_BLOCK =
  "SeparationOfDutiesWouldBlock";
export const METRIC_SEPARATION_OF_DUTIES_REFUSED = "SeparationOfDutiesRefused";
export const METRIC_SEPARATION_OF_DUTIES_MODE_UNRESOLVED =
  "SeparationOfDutiesModeUnresolved";
export const DIMENSION_SEPARATION_PATH = "Path";

// ── Governance-ledger write failures (CIT-698) ───────────────────────────
// Emitted by utils/governance-ledger-writer.ts (Count) on every
// LedgerWriteError, under the dimension sets [Scope] and []. The
// citadel-ledger-write-error alarm in lib/telemetry-stack.ts reads the
// dimension-less set. Import these at both the emission and the alarm site.
export const METRIC_NAMESPACE_GOVERNANCE = "Citadel/Governance";
export const METRIC_LEDGER_WRITE_ERROR = "LedgerWriteError";
export const DIMENSION_SCOPE = "Scope";
