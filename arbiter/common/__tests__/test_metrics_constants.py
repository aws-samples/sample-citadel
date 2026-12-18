"""Literal-value pin tests for arbiter/common/metrics_constants.py.

The downstream dashboards story depends on these exact strings — a rename
here is a breaking change for that story, so every literal is pinned by an
explicit equality assertion (not just "is a string" / "is truthy").
"""
from common import metrics_constants as mc


def test_namespace_is_pinned():
    assert mc.METRIC_NAMESPACE == 'Citadel/Workflows'


def test_metric_names_are_pinned():
    assert mc.METRIC_NODE_DURATION_MS == 'NodeDurationMs'
    assert mc.METRIC_NODE_FAILURE == 'NodeFailure'
    assert mc.METRIC_NODE_QUEUE_WAIT_MS == 'NodeQueueWaitMs'
    assert mc.METRIC_NODE_COLD_START == 'NodeColdStart'


def test_retry_governance_smell_metric_is_pinned():
    assert mc.METRIC_RETRY_GOVERNANCE_SMELL == 'RetryGovernanceSmell'


def test_units_are_pinned():
    assert mc.UNIT_MILLISECONDS == 'Milliseconds'
    assert mc.UNIT_COUNT == 'Count'


def test_dimension_keys_are_pinned():
    assert mc.DIMENSION_WORKFLOW_ID == 'WorkflowId'
    assert mc.DIMENSION_AGENT_ID == 'AgentId'


def test_unbound_agent_code_refused_metric_is_pinned():
    assert mc.METRIC_UNBOUND_AGENT_CODE_REFUSED == 'UnboundAgentCodeRefused'


def test_agent_runner_failed_metric_is_pinned():
    """CIT-872: the worker counts the runs the agent runner itself failed."""
    assert mc.METRIC_AGENT_RUNNER_FAILED == 'AgentRunnerFailed'


def test_constitution_table_mismatch_metric_is_pinned():
    """CIT-664: the shadow comparison of the parent's verdict table."""
    assert mc.GOVERNANCE_METRIC_NAMESPACE == 'Citadel/Governance'
    assert mc.METRIC_CONSTITUTION_TABLE_MISMATCH == 'ConstitutionTableMismatch'


def test_tool_spec_gate_refused_metric_is_pinned():
    assert mc.METRIC_TOOL_SPEC_GATE_REFUSED == 'ToolSpecGateRefused'
    assert mc.DIMENSION_GATE_REASON == 'GateReason'


def test_tool_spec_gate_reasons_are_pinned():
    """The dimension values are low-cardinality and form the alarm contract."""
    assert mc.TOOL_SPEC_GATE_REASONS == (
        'table_unset',
        'load_error',
        'spec_table_unset',
    )


def test_supervisor_approval_metric_family_is_pinned():
    """CIT-032: the supervisor escalation wait. Emitted by the supervisor and
    the supervisor watchdog into one namespace (both roles may already write
    Citadel/Arbiter), so a dashboard reads the whole family from one place."""
    assert mc.ARBITER_METRIC_NAMESPACE == 'Citadel/Arbiter'
    assert mc.METRIC_SUPERVISOR_APPROVAL_PARKED == 'SupervisorApprovalParked'
    assert mc.METRIC_SUPERVISOR_APPROVAL_DECIDED == 'SupervisorApprovalDecided'
    assert mc.METRIC_SUPERVISOR_APPROVAL_WAIT_SECONDS == 'SupervisorApprovalWaitSeconds'
    assert mc.METRIC_SUPERVISOR_APPROVAL_RESUME_FAILED == 'SupervisorApprovalResumeFailed'
    assert mc.METRIC_SUPERVISOR_APPROVAL_LATE_DECISION == 'SupervisorApprovalLateDecision'
    assert mc.METRIC_SUPERVISOR_APPROVAL_CONFLICT == 'SupervisorApprovalConflict'
    assert mc.METRIC_SUPERVISOR_ROUNDS == 'SupervisorRounds'
    assert mc.METRIC_SUPERVISOR_PARKED_ORCHESTRATIONS == 'SupervisorParkedOrchestrations'
    assert mc.METRIC_SUPERVISOR_PARKED_OLDEST_AGE_SECONDS == 'SupervisorParkedOldestAgeSeconds'


def test_supervisor_approval_units_and_dimensions_are_pinned():
    assert mc.UNIT_SECONDS == 'Seconds'
    assert mc.DIMENSION_DECISION == 'Decision'
    assert mc.DIMENSION_REASON == 'Reason'


def test_supervisor_approval_dimension_values_are_pinned():
    """Low-cardinality dimension values; never an orchestration id."""
    assert mc.SUPERVISOR_APPROVAL_DECISIONS == ('approved', 'denied', 'expired')
    assert mc.SUPERVISOR_APPROVAL_FAILURE_REASONS == (
        'missing_row',
        'token_mismatch',
        'org_mismatch',
        'input_hash',
        'ledger',
        'send',
        'tracking',
        'invalid_request',
    )
