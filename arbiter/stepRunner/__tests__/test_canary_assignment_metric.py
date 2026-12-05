"""Tests for ``executor._emit_canary_assignment_metric``.

The helper called a CloudWatch accessor (``_get_cloudwatch``) that this
module never defined; the module's accessor is ``_get_cloudwatch_client``.
The helper's ``except Exception`` caught the resulting ``NameError`` and
logged a warning, so the canary-assignment metric was silently never
emitted. These tests assert the metric reaches ``put_metric_data`` and that
emission stays best-effort.
"""
import logging
import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(__file__), '..'))

from unittest.mock import MagicMock, patch

import pytest

from common.metrics_constants import (
    DIMENSION_RELEASE_ARM,
    DIMENSION_WORKFLOW_ID,
    METRIC_CANARY_ASSIGNMENT,
    METRIC_NAMESPACE,
)

FAILURE_LOG_FRAGMENT = 'canary-assignment metric emit failed'


@pytest.fixture(autouse=True)
def _clean_env():
    saved = {}
    for key in ('RELEASE_DISPATCH_ENVIRONMENT', 'RELEASE_DEFAULT_ORG_ID'):
        saved[key] = os.environ.pop(key, None)
    yield
    for key, value in saved.items():
        if value is not None:
            os.environ[key] = value
        else:
            os.environ.pop(key, None)


def test_canary_metric_is_put_with_arm_and_workflow_dimensions(caplog):
    import executor

    cw = MagicMock()
    with patch.object(executor, '_get_cloudwatch_client', return_value=cw), \
         caplog.at_level(logging.WARNING):
        executor._emit_canary_assignment_metric('candidate', workflow_id='wf-1')

    assert FAILURE_LOG_FRAGMENT not in caplog.text
    cw.put_metric_data.assert_called_once()
    kwargs = cw.put_metric_data.call_args.kwargs
    assert kwargs['Namespace'] == METRIC_NAMESPACE
    [datum] = kwargs['MetricData']
    assert datum['MetricName'] == METRIC_CANARY_ASSIGNMENT
    assert datum['Value'] == 1.0
    assert {'Name': DIMENSION_RELEASE_ARM, 'Value': 'candidate'} in datum['Dimensions']
    assert {'Name': DIMENSION_WORKFLOW_ID, 'Value': 'wf-1'} in datum['Dimensions']


def test_canary_metric_omits_workflow_dimension_when_workflow_id_empty():
    import executor

    cw = MagicMock()
    with patch.object(executor, '_get_cloudwatch_client', return_value=cw):
        executor._emit_canary_assignment_metric('stable')

    [datum] = cw.put_metric_data.call_args.kwargs['MetricData']
    assert datum['Dimensions'] == [{'Name': DIMENSION_RELEASE_ARM, 'Value': 'stable'}]


def test_canary_metric_not_emitted_for_unknown_arm():
    import executor

    cw = MagicMock()
    with patch.object(executor, '_get_cloudwatch_client', return_value=cw):
        executor._emit_canary_assignment_metric('bogus', workflow_id='wf-1')

    cw.put_metric_data.assert_not_called()


def test_canary_metric_emit_failure_never_raises(caplog):
    import executor

    cw = MagicMock()
    cw.put_metric_data.side_effect = RuntimeError('throttled')
    with patch.object(executor, '_get_cloudwatch_client', return_value=cw), \
         caplog.at_level(logging.WARNING):
        executor._emit_canary_assignment_metric('stable', workflow_id='wf-1')

    assert FAILURE_LOG_FRAGMENT in caplog.text
    assert 'throttled' in caplog.text


def test_canary_metric_client_construction_failure_never_raises():
    import executor

    with patch.object(
        executor, '_get_cloudwatch_client', side_effect=RuntimeError('no creds')
    ):
        executor._emit_canary_assignment_metric('stable', workflow_id='wf-1')


def test_release_gate_resolved_release_emits_canary_metric_through_gate():
    """The real call site: a RESOLVED release in the gate emits the metric."""
    import executor

    cw = MagicMock()
    state = MagicMock(enforcement_mode='strict', effective_at=None)
    resolution = MagicMock(
        status=executor.ReleaseResolutionStatus.RESOLVED,
        release={'releaseId': 'r1'},
        arm='candidate',
        error=None,
    )
    with patch.object(executor, '_get_cloudwatch_client', return_value=cw), \
         patch.object(executor, 'load_governance_state', return_value=state), \
         patch.object(executor, 'resolve_release', return_value=resolution):
        os.environ['RELEASE_DISPATCH_ENVIRONMENT'] = 'PROD'
        os.environ['RELEASE_DEFAULT_ORG_ID'] = 'Default'
        executor._check_release_gate('agent-A', 'wf-1', 'exec-1')

    names = [
        datum['MetricName']
        for call in cw.put_metric_data.call_args_list
        for datum in call.kwargs['MetricData']
    ]
    assert METRIC_CANARY_ASSIGNMENT in names
