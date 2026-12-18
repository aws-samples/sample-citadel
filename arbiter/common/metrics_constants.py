"""Shared CloudWatch metric constants for the Python arbiter tier.

Single source of truth for metric names, units, and dimension keys emitted
by the step runner and the worker. A downstream dashboards story consumes
these names/dimensions directly, so they are a CONTRACT: changing a literal
value here is a breaking change for that story. Pinned by literal-value
tests in ``common/__tests__/test_metrics_constants.py``.

Namespace: reuses ``Citadel/Workflows`` — the step runner's existing
workflow-metric namespace (``NodeDurationMs`` / ``NodeFailure`` already ship
there). Splitting node-lifecycle metrics into a second namespace would only
fragment the dashboards story's queries for no isolation benefit (all of
these metrics describe the same DAG node lifecycle), so this story extends
the existing namespace rather than introducing a new one.

Dimensions are intentionally low-cardinality (WorkflowId, AgentId) — never
executionId/nodeId, which would blow up CloudWatch custom-metric cardinality
(and cost) per the existing ``NodeDurationMs``/``NodeFailure`` convention.
"""

# --- Namespace ---------------------------------------------------------------

METRIC_NAMESPACE = 'Citadel/Workflows'

# --- Metric names -------------------------------------------------------------

# Per-node wall-clock duration (startedAt -> completedAt), already emitted by
# the step runner prior to this change.
METRIC_NODE_DURATION_MS = 'NodeDurationMs'

# Terminal (non-retryable) node failure count, already emitted by the step
# runner prior to this change.
METRIC_NODE_FAILURE = 'NodeFailure'

# Queue-wait: dispatch (SQS send) -> worker-start delta. Emitted by the step
# runner from timestamps carried additively on the node-result event
# (dispatchedAt from the dispatch message, workerStartedAt from the worker).
METRIC_NODE_QUEUE_WAIT_MS = 'NodeQueueWaitMs'

# Agent cold start: emitted by the worker (Lambda tier only — see module
# docstring in workerWrapper/index.py for why the AgentCore Runtime intake
# container is out of scope) exactly once per container lifetime, the first
# time a workflow node is dispatched into a fresh execution environment.
METRIC_NODE_COLD_START = 'NodeColdStart'

# Runtime backstop metric (Count) for the runId silent-regression guard
# (Pass 1, decision f1cbd5ef): emitted WARN-level whenever a finding or
# dispatch is written runId-absent. Observability only — never gates
# dispatch or a fail-closed write. Mirrors the TS backend tier's
# METRIC_UNSTAMPED_DISPATCH in backend/src/utils/metrics-constants.ts.
# Pinned per the "do NOT retype metric names" lesson — always import this
# constant at the emission call site, never hand-type the string literal.
METRIC_UNSTAMPED_DISPATCH = 'UnstampedDispatch'

# Governance-smell backstop (board task 9099b8cb, failure taxonomy): emitted
# WARN-level exactly once when a node-failure retry decision is reached for a
# SETTLED denial (policy-denied / authz) — i.e. a stale/tampered per-node
# retryableErrors tried to WIDEN a never-retry governance class. Observability
# only; the taxonomy already refuses the retry (fail-closed). Low-cardinality
# (WorkflowId dimension only), pinned by literal-value tests — never hand-type
# the string at the emission site.
METRIC_RETRY_GOVERNANCE_SMELL = 'RetryGovernanceSmell'

# Worker isolation (Count): same-uid processes that survived an agent child's
# process-group kill and were SIGKILLed by the stray-process sweep. Any
# non-zero value means agent code tried to outlive its invocation.
METRIC_WORKER_STRAY_PROCESSES_KILLED = 'WorkerStrayProcessesKilled'

# Agent runner (CIT-872, Count, no dimension): runs the agent runner function
# itself failed, counted by the worker that invokes it: the invoke raised
# (including a throttle), the function answered with a function error, or the
# answer was not the version-1 envelope. A child that exits non-zero inside a
# runner that answered normally is a node failure, not a runner failure. The
# runner's process exits after every run (CIT-852) and on dev Lambda's own
# ``Errors`` metric for it counted 1 per run (Sum 5 for 5 runs; observed once,
# 2026-12-18), so it does not measure failed runs; the alarm reads this metric
# instead.
METRIC_AGENT_RUNNER_FAILED = 'AgentRunnerFailed'

# Agent code key binding (CIT-750, Count): the worker refused to load agent
# code because the record carries no ``codeKey`` and ``codeSha256`` (or no
# record id). Nothing is read from S3 in that case, and in particular never from
# the shared flat ``agents/{basename}`` key. A non-zero value counts legacy
# records whose owner must re-save their code (``updateAgentCode`` writes the
# scoped key and stamps both fields). Dimensioned by Site, the call site.
METRIC_UNBOUND_AGENT_CODE_REFUSED = 'UnboundAgentCodeRefused'

# Governance outbox (Count): lines the worker dropped because the agent
# subprocess wrote identity fields that disagree with the dispatch, or an
# unknown scope. Any non-zero value means a forged or corrupt outbox line.
METRIC_GOVERNANCE_OUTBOX_REJECTED = 'GovernanceOutboxRejected'

# Approval policies (Count): tool calls a policy would have denied or held for
# approval but did not, because the effective enforcement mode is shadow or
# permissive. Counted by the worker when it drains the findings outbox.
METRIC_APPROVAL_POLICY_WOULD_BLOCK = 'ApprovalPolicyWouldBlock'

# Constitution verdict table (CIT-664, Count): the parent computes a per-tool
# verdict table before it spawns the agent child and, when it drains the
# findings outbox, compares each constitution finding with it. One count per
# finding whose decision differs from the table's. Shadow only: the child's
# decision still governs. Emitted in the governance namespace (the one the
# backend's governance metrics use), not in ``METRIC_NAMESPACE``. Dimensions are
# low-cardinality: ``Mode`` (strict | shadow | permissive | unknown) and
# ``Direction`` (table_stricter | child_stricter); never a tool or agent id.
GOVERNANCE_METRIC_NAMESPACE = 'Citadel/Governance'
METRIC_CONSTITUTION_TABLE_MISMATCH = 'ConstitutionTableMismatch'

# Dispatch-time tool ExecutionSpecification gate (CIT-578, finding ef2332be):
# Count emitted by the worker when the gate refuses a dispatch because it could
# not run or could not trust its inputs, i.e. the failures that previously let
# a code-generating tool through unchecked. Dimensioned ONLY by the
# low-cardinality GateReason below. Any non-zero value means agents are being
# refused; a persistent ``table_unset`` means a deploy lost the wiring.
METRIC_TOOL_SPEC_GATE_REFUSED = 'ToolSpecGateRefused'
DIMENSION_GATE_REASON = 'GateReason'
# table_unset      - TOOLS_CONFIG_TABLE is not configured on the worker.
# load_error       - the tool-config read failed or left keys unprocessed.
# spec_table_unset - a tool has a bound spec but EXECUTION_SPECS_TABLE is unset.
TOOL_SPEC_GATE_REASONS = ('table_unset', 'load_error', 'spec_table_unset')

# --- Units ---------------------------------------------------------------

UNIT_MILLISECONDS = 'Milliseconds'
UNIT_COUNT = 'Count'

# --- Dimension keys ------------------------------------------------------

DIMENSION_WORKFLOW_ID = 'WorkflowId'
DIMENSION_AGENT_ID = 'AgentId'

# Release-aware dispatch (this story): per-mode dispatch outcome counters
# so the release-gate rollout can be measured before strict is flipped.
# Mirrors the TS backend tier's METRIC_RELEASE_DISPATCH_EVALUATED /
# METRIC_RELEASE_DISPATCH_WOULD_BLOCK / METRIC_RELEASE_DISPATCH_REFUSED in
# backend/src/utils/metrics-constants.ts. Dimensions: WorkflowId (existing,
# above) plus DIMENSION_RELEASE_MODE and DIMENSION_RELEASE_OUTCOME (both
# low-cardinality — 3 modes x 4 status literals).

# Emitted on every governed dispatch once RELEASE_DISPATCH_ENVIRONMENT is
# set, in every mode — the baseline "the gate ran" counter.
METRIC_RELEASE_DISPATCH_EVALUATED = 'ReleaseDispatchEvaluated'

# Emitted in shadow mode (and, informationally, permissive) whenever the
# resolution would have caused a refusal had the mode been strict. Never
# emitted in strict mode itself — strict either proceeds or refuses, it
# does not also "would-block".
METRIC_RELEASE_DISPATCH_WOULD_BLOCK = 'ReleaseDispatchWouldBlock'

# Emitted only in strict mode, only when dispatch is actually refused.
METRIC_RELEASE_DISPATCH_REFUSED = 'ReleaseDispatchRefused'

DIMENSION_RELEASE_MODE = 'ReleaseDispatchMode'
DIMENSION_RELEASE_OUTCOME = 'ReleaseDispatchOutcome'

# Canary arm assignment (attribution-only, decision D2): per-dispatch
# counter of which arm a stickiness key resolved to. Dimensioned ONLY by
# low-cardinality keys — WorkflowId (existing) x ReleaseArm
# (stable|candidate). releaseId is high-cardinality and MUST NOT be a
# CloudWatch dimension (it lives on the usage row / cost ledger / findings)
# per this module's cardinality rule. Mirrors the TS backend tier's
# METRIC_CANARY_ASSIGNMENT / DIMENSION_RELEASE_ARM in
# backend/src/utils/metrics-constants.ts.
METRIC_CANARY_ASSIGNMENT = 'CanaryAssignment'
DIMENSION_RELEASE_ARM = 'ReleaseArm'

# Record-approval dispatch gate (step 5c, CIT-041 PR2): mirrors the
# ReleaseDispatch* counter family above exactly — same dimensions
# (DIMENSION_RELEASE_MODE, DIMENSION_WORKFLOW_ID, DIMENSION_RELEASE_OUTCOME),
# same semantics (Evaluated always, WouldBlock in permissive/shadow,
# Refused only in strict), separate metric names so the approval gate's
# rollout can be measured independently of the release gate's.
METRIC_APPROVAL_DISPATCH_EVALUATED = 'ApprovalDispatchEvaluated'
METRIC_APPROVAL_DISPATCH_WOULD_BLOCK = 'ApprovalDispatchWouldBlock'
METRIC_APPROVAL_DISPATCH_REFUSED = 'ApprovalDispatchRefused'

# Authority-graph dispatch gate of the step runner (CIT-817): the same counter
# family and dimensions again (DIMENSION_RELEASE_MODE, DIMENSION_WORKFLOW_ID,
# DIMENSION_RELEASE_OUTCOME), for the engine decision made on each workflow node
# dispatch. The mode dimension is the gate's own staged mode, not the shared
# governance mode. Evaluated: the gate ran. WouldBlock: shadow or permissive let
# through a dispatch strict would have refused (the soak signal). Refused: strict
# refused it.
METRIC_AUTHORITY_DISPATCH_EVALUATED = 'AuthorityDispatchEvaluated'
METRIC_AUTHORITY_DISPATCH_WOULD_BLOCK = 'AuthorityDispatchWouldBlock'
METRIC_AUTHORITY_DISPATCH_REFUSED = 'AuthorityDispatchRefused'

# CIT-030: Emitted when _park_node_awaiting_approval fails for any reason
# other than a ConditionalCheckFailedException (the expected "already parked"
# no-op).  Observability for the fail-closed park path: a park failure leaves
# the node pending for retry rather than dispatching it, so this metric is the
# signal that a frontier pass was intentionally held back.
METRIC_APPROVAL_PARK_FAILED = 'ApprovalParkFailed'

# Supervisor tenant-guard: emitted when the orchestration row's orgId
# disagrees with the event detail's orgId (decision 512b2f58). Fail-closed
# — the dispatch is refused. Dimensions: Component (always 'Supervisor').
METRIC_SUPERVISOR_ORG_SOURCE_MISMATCH = 'SupervisorOrgSourceMismatch'

# --- Supervisor escalation wait (CIT-032) --------------------------------------
#
# A supervisor orchestration parked on an ESCALATE decision waits for a human
# decision. The supervisor (park, decision, resume) and the supervisor watchdog
# (expiry) both emit this family, so it lives in ONE namespace, the one both
# roles' PutMetricData grants already allow (Citadel/Arbiter, where
# SupervisorOrgSourceMismatch also lives), rather than METRIC_NAMESPACE.
# Dimensions are low-cardinality (a decision or a failure reason), never an
# orchestration id.
ARBITER_METRIC_NAMESPACE = 'Citadel/Arbiter'

UNIT_SECONDS = 'Seconds'
DIMENSION_DECISION = 'Decision'
DIMENSION_REASON = 'Reason'

# Count, no dimension: an orchestration was parked awaiting a decision.
METRIC_SUPERVISOR_APPROVAL_PARKED = 'SupervisorApprovalParked'
# Count, Decision=approved|denied|expired: the wait ended with that outcome.
METRIC_SUPERVISOR_APPROVAL_DECIDED = 'SupervisorApprovalDecided'
# Seconds, Decision=...: requestedAt -> decision (the E16 SLO input, CIT-033).
METRIC_SUPERVISOR_APPROVAL_WAIT_SECONDS = 'SupervisorApprovalWaitSeconds'
# Count, Reason=...: a resume that could not run and was refused or raised.
METRIC_SUPERVISOR_APPROVAL_RESUME_FAILED = 'SupervisorApprovalResumeFailed'
# Count: a decision reached an orchestration the watchdog had already failed.
METRIC_SUPERVISOR_APPROVAL_LATE_DECISION = 'SupervisorApprovalLateDecision'
# Count: a second, different decision lost to the first one.
METRIC_SUPERVISOR_APPROVAL_CONFLICT = 'SupervisorApprovalConflict'
# Count, no dimension: the rounds (Converse calls) one supervisor orchestration
# used, emitted once when it ends (CIT-632). Read the maximum against
# SUPERVISOR_MAX_ROUNDS to see how close real orchestrations run to the cap.
METRIC_SUPERVISOR_ROUNDS = 'SupervisorRounds'
# Gauges the watchdog emits every sweep, 0 included.
METRIC_SUPERVISOR_PARKED_ORCHESTRATIONS = 'SupervisorParkedOrchestrations'
METRIC_SUPERVISOR_PARKED_OLDEST_AGE_SECONDS = 'SupervisorParkedOldestAgeSeconds'

SUPERVISOR_APPROVAL_DECISIONS = ('approved', 'denied', 'expired')
# missing_row      - the orchestration row is gone.
# token_mismatch   - the resume token differs from the one on the row.
# org_mismatch     - the event org differs from the row org (or the row has none).
# input_hash       - a held call's input no longer matches its recorded hash.
# ledger           - the decision finding could not be written.
# send             - the approved call could not be dispatched.
# tracking         - the workflow tracking row could not be updated.
# invalid_request  - the row holds no usable orchestration approval request.
SUPERVISOR_APPROVAL_FAILURE_REASONS = (
    'missing_row',
    'token_mismatch',
    'org_mismatch',
    'input_hash',
    'ledger',
    'send',
    'tracking',
    'invalid_request',
)
