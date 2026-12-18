"""CloudWatch Embedded Metric Format emitter for the worker.

Writes one structured log line that CloudWatch turns into a metric. No
``PutMetricData`` call and no IAM grant: it is safe on the spawn path and in
the drain, where a telemetry failure must never alter the outcome.

Bundle-sibling module (top-level importable, no ``arbiter.`` prefix). The
metric names live in ``common.metrics_constants``; the inline fallback keeps
dispatch working while ``common`` is not bundled with the worker, and
``__tests__/test_worker_invocation_isolation.py`` pins the two together.
"""

from __future__ import annotations

import json
import time

try:
    from common.metrics_constants import (  # noqa: E402
        GOVERNANCE_METRIC_NAMESPACE,
        METRIC_AGENT_RUNNER_FAILED,
        METRIC_APPROVAL_POLICY_WOULD_BLOCK,
        METRIC_CONSTITUTION_TABLE_MISMATCH,
        METRIC_GOVERNANCE_OUTBOX_REJECTED,
        METRIC_UNBOUND_AGENT_CODE_REFUSED,
        DIMENSION_GATE_REASON,
        METRIC_NAMESPACE,
        METRIC_TOOL_SPEC_GATE_REFUSED,
        METRIC_WORKER_STRAY_PROCESSES_KILLED,
        UNIT_COUNT,
    )
except ImportError:  # pragma: no cover — Lambda bundle path before common is bundled
    METRIC_NAMESPACE = 'Citadel/Workflows'  # type: ignore[assignment]
    METRIC_WORKER_STRAY_PROCESSES_KILLED = 'WorkerStrayProcessesKilled'  # type: ignore[assignment]
    METRIC_AGENT_RUNNER_FAILED = 'AgentRunnerFailed'  # type: ignore[assignment]
    METRIC_GOVERNANCE_OUTBOX_REJECTED = 'GovernanceOutboxRejected'  # type: ignore[assignment]
    METRIC_UNBOUND_AGENT_CODE_REFUSED = 'UnboundAgentCodeRefused'  # type: ignore[assignment]
    METRIC_APPROVAL_POLICY_WOULD_BLOCK = 'ApprovalPolicyWouldBlock'  # type: ignore[assignment]
    GOVERNANCE_METRIC_NAMESPACE = 'Citadel/Governance'  # type: ignore[assignment]
    METRIC_CONSTITUTION_TABLE_MISMATCH = 'ConstitutionTableMismatch'  # type: ignore[assignment]
    METRIC_TOOL_SPEC_GATE_REFUSED = 'ToolSpecGateRefused'  # type: ignore[assignment]
    DIMENSION_GATE_REASON = 'GateReason'  # type: ignore[assignment]
    UNIT_COUNT = 'Count'  # type: ignore[assignment]


def emit_count(
    name: str,
    value: int | float,
    *,
    dimensions: dict | None = None,
    namespace: str | None = None,
    print_fn=print,
) -> None:
    """Emit one Count metric as an EMF log line. Never raises.

    ``dimensions`` is an optional ``{key: value}`` map of LOW-cardinality
    dimensions (never an execution or node id); without it the metric is
    dimensionless, exactly as before. ``namespace`` defaults to the workflow
    metric namespace; the governance metrics pass ``Citadel/Governance``.
    """
    try:
        dims = dict(dimensions or {})
        doc = {
            '_aws': {
                'Timestamp': int(time.time() * 1000),
                'CloudWatchMetrics': [{
                    'Namespace': namespace or METRIC_NAMESPACE,
                    'Dimensions': [sorted(dims)],
                    'Metrics': [{'Name': name, 'Unit': UNIT_COUNT}],
                }],
            },
            name: value,
        }
        doc.update(dims)
        print_fn(json.dumps(doc))
    except Exception:  # noqa: BLE001 — telemetry must never raise
        pass  # intentional-empty-catch: metrics are best-effort
