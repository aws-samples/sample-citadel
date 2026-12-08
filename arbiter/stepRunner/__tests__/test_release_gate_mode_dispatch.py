"""The Step Runner's release gate runs in its own mode (CIT-734).

``_check_release_gate`` used to follow the shared governance mode
(``state.enforcement_mode``). It now follows ``resolve_release_gate_mode``:
``/citadel/governance/release-gate/{env}`` tightened by the execution's
organisation override. Every other gate keeps the shared mode. These tests set
the two apart and check which one each decision reads.
"""
import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(__file__), '..'))

from unittest.mock import MagicMock, patch

import pytest

CUTOFF = '2026-05-15T00:00:00Z'
AFTER_CUTOFF = '2026-06-01T00:00:00Z'
RECORD_ID = 'rec-0001'
NODE = {'id': 'n0', 'agentId': RECORD_ID, 'data': {}}


@pytest.fixture(autouse=True)
def _env(monkeypatch):
    for key in ('RELEASE_DEFAULT_ORG_ID', 'REGISTRY_ENABLED', 'REGISTRY_ID',
                'WORKER_QUEUE_URL', 'AGENT_CONFIG_TABLE'):
        monkeypatch.delenv(key, raising=False)
    monkeypatch.setenv('RELEASE_DISPATCH_ENVIRONMENT', 'DEV')
    monkeypatch.setenv('WORKER_QUEUE_URL', 'https://sqs.fake/worker-queue')


class _Table:
    def __init__(self, rows):
        self._rows = rows

    def get_item(self, Key):
        key = tuple(Key[k] for k in sorted(Key))
        return {'Item': self._rows[key]} if key in self._rows else {}


class _Resource:
    def __init__(self, rows):
        self._rows = rows

    def Table(self, name):
        return _Table(self._rows)


def _agents():
    return _Resource({(RECORD_ID,): {
        'agentId': RECORD_ID, 'registryStatus': 'APPROVED', 'createdAt': AFTER_CUTOFF,
    }})


def _status(name):
    import executor
    return getattr(executor.ReleaseResolutionStatus, name)


def _gate(shared_mode, release_mode, status='NO_POINTER', org_id='org-a'):
    """Run ``_check_release_gate`` with the shared mode and the release mode
    apart. Returns (result, gate-mode mock, metric mock)."""
    import executor
    state = MagicMock(enforcement_mode=shared_mode, effective_at=CUTOFF)
    resolution = MagicMock(status=_status(status), error='throttled')
    with patch.object(executor, 'load_governance_state', return_value=state), \
         patch.object(executor, 'resolve_release_gate_mode',
                      return_value=release_mode) as gate_mode, \
         patch.object(executor, 'resolve_release', return_value=resolution), \
         patch.object(executor, 'AGENT_CONFIG_TABLE', 'fake-agents'), \
         patch.object(executor, '_dynamodb', _agents()), \
         patch.object(executor, '_emit_release_dispatch_metric') as metric:
        result = executor._check_release_gate(RECORD_ID, 'wf-1', 'exec-1', org_id=org_id)
    return result, gate_mode, metric


class TestReleaseGateFollowsItsOwnMode:
    def test_shared_strict_with_release_gate_shadow_proceeds(self):
        result, _, _ = _gate('strict', 'shadow')

        assert result == (False, None)

    def test_shadow_records_would_block_for_the_refusal_strict_would_make(self):
        _, _, metric = _gate('strict', 'shadow')

        kwargs = metric.call_args.kwargs
        assert kwargs['mode'] == 'shadow'
        assert kwargs['outcome'] == 'proceed'
        assert kwargs['would_block'] is True

    def test_shared_shadow_with_release_gate_strict_refuses(self):
        result, _, _ = _gate('shadow', 'strict')

        assert result == (True, 'no_release_resolvable')

    def test_strict_refusal_is_recorded_as_refused(self):
        _, _, metric = _gate('shadow', 'strict')

        kwargs = metric.call_args.kwargs
        assert kwargs['mode'] == 'strict'
        assert kwargs['outcome'] == 'refused'

    def test_shared_permissive_with_release_gate_strict_refuses(self):
        result, _, _ = _gate('permissive', 'strict')

        assert result == (True, 'no_release_resolvable')

    def test_shadow_lookup_failure_proceeds_with_would_block(self):
        result, _, metric = _gate('strict', 'shadow', status='LOOKUP_FAILED')

        assert result == (False, None)
        assert metric.call_args.kwargs['would_block'] is True

    def test_strict_lookup_failure_refuses_even_when_shared_is_shadow(self):
        result, _, _ = _gate('shadow', 'strict', status='LOOKUP_FAILED')

        assert result == (True, 'release_lookup_failed')

    @pytest.mark.parametrize('mode', ['permissive', 'shadow', 'strict'])
    def test_resolved_release_proceeds_in_every_release_mode(self, mode):
        result, _, metric = _gate('strict', mode, status='RESOLVED')

        assert result == (False, None)
        assert metric.call_args.kwargs['would_block'] is False

    def test_execution_without_an_org_proceeds_in_release_shadow(self):
        result, _, metric = _gate('strict', 'shadow', org_id=None)

        assert result == (False, None)
        assert metric.call_args.kwargs['would_block'] is True

    def test_execution_without_an_org_is_refused_in_release_strict(self):
        result, _, _ = _gate('shadow', 'strict', org_id=None)

        assert result == (True, 'release_org_unconfigured')


class TestModeIsReadForTheExecutionOrganisation:
    def test_the_mode_reader_gets_the_execution_org(self):
        _, gate_mode, _ = _gate('strict', 'shadow', org_id='org-a')

        gate_mode.assert_called_once_with('org-a')

    def test_an_execution_without_an_org_asks_for_no_override(self):
        _, gate_mode, _ = _gate('strict', 'shadow', org_id=None)

        gate_mode.assert_called_once_with(None)

    def test_the_gate_is_not_consulted_when_the_feature_switch_is_unset(self, monkeypatch):
        import executor
        monkeypatch.delenv('RELEASE_DISPATCH_ENVIRONMENT')

        with patch.object(executor, 'resolve_release_gate_mode') as gate_mode:
            result = executor._check_release_gate(RECORD_ID, 'wf-1', 'exec-1', org_id='org-a')

        assert result == (False, None)
        gate_mode.assert_not_called()


class TestOtherGatesKeepTheSharedMode:
    def _approval_gate(self, shared_mode, release_mode):
        import executor
        state = MagicMock(enforcement_mode=shared_mode, effective_at=CUTOFF)
        table = MagicMock()
        table.get_item.return_value = {
            'Item': {'agentId': RECORD_ID, 'registryStatus': 'DRAFT'},
        }
        dynamodb = MagicMock()
        dynamodb.Table.return_value = table
        with patch.object(executor, 'load_governance_state', return_value=state), \
             patch.object(executor, 'resolve_release_gate_mode',
                          return_value=release_mode) as gate_mode, \
             patch.object(executor, '_dynamodb', dynamodb), \
             patch.object(executor, '_emit_approval_dispatch_metric') as metric:
            result = executor._check_approval_gate(RECORD_ID, 'wf-1', 'exec-1', org_id='org-a')
        return result, gate_mode, metric

    def test_approval_gate_refuses_in_shared_strict_when_release_gate_is_shadow(self):
        (refused, _), _, metric = self._approval_gate('strict', 'shadow')

        assert refused is True
        assert metric.call_args.kwargs['mode'] == 'strict'

    def test_approval_gate_does_not_refuse_in_shared_shadow_when_release_gate_is_strict(self):
        (refused, _), _, metric = self._approval_gate('shadow', 'strict')

        assert refused is False
        assert metric.call_args.kwargs['mode'] == 'shadow'

    def test_approval_gate_never_asks_for_the_release_gate_mode(self):
        _, gate_mode, _ = self._approval_gate('strict', 'shadow')

        gate_mode.assert_not_called()


class TestInvokeNodeEndToEnd:
    def _invoke(self, shared_mode, release_mode):
        import executor
        sqs = MagicMock()
        state = MagicMock(enforcement_mode=shared_mode, effective_at=CUTOFF)
        resolution = MagicMock(status=_status('NO_POINTER'), error=None)
        with patch.object(executor, '_executions_table', MagicMock()), \
             patch.object(executor, 'events', MagicMock()), \
             patch.object(executor, '_get_sqs_client', return_value=sqs), \
             patch.object(executor, 'load_governance_state', return_value=state), \
             patch.object(executor, 'resolve_release_gate_mode',
                          return_value=release_mode), \
             patch.object(executor, 'resolve_release', return_value=resolution), \
             patch.object(executor, '_check_approval_gate', return_value=(False, None)), \
             patch.object(executor, 'AGENT_CONFIG_TABLE', 'fake-agents'), \
             patch.object(executor, '_dynamodb', _agents()), \
             patch.object(executor, '_emit_release_dispatch_metric'), \
             patch.object(executor, 'handle_node_failure') as fail:
            executor.invoke_node(
                'exec-1', 'wf-1', NODE, {'k': 'v'}, {'cfg': 1}, org_id='org-a',
            )
        return sqs, fail

    def test_release_shadow_sends_the_node_to_the_worker(self):
        sqs, fail = self._invoke('strict', 'shadow')

        sqs.send_message.assert_called_once()
        fail.assert_not_called()

    def test_release_strict_fails_the_node_and_sends_nothing(self):
        sqs, fail = self._invoke('shadow', 'strict')

        sqs.send_message.assert_not_called()
        fail.assert_called_once_with('exec-1', 'n0', 'no_release_resolvable')


class TestWouldBlockMetricReachesCloudWatch:
    """End to end through ``_emit_release_dispatch_metric`` (no patch)."""

    def _data(self, shared, release):
        import executor
        cw = MagicMock()
        state = MagicMock(enforcement_mode=shared, effective_at=CUTOFF)
        resolution = MagicMock(status=_status('NO_POINTER'), error=None)
        with patch.object(executor, 'load_governance_state', return_value=state), \
             patch.object(executor, 'resolve_release_gate_mode', return_value=release), \
             patch.object(executor, 'resolve_release', return_value=resolution), \
             patch.object(executor, 'AGENT_CONFIG_TABLE', 'fake-agents'), \
             patch.object(executor, '_dynamodb', _agents()), \
             patch.object(executor, '_get_cloudwatch_client', return_value=cw):
            executor._check_release_gate(RECORD_ID, 'wf-1', 'exec-1', org_id='org-a')
        return [d for c in cw.put_metric_data.call_args_list
                for d in c.kwargs['MetricData']]

    def test_shadow_emits_release_dispatch_would_block(self):
        names = [d['MetricName'] for d in self._data('strict', 'shadow')]

        assert 'ReleaseDispatchWouldBlock' in names
        assert 'ReleaseDispatchRefused' not in names

    def test_strict_emits_release_dispatch_refused_and_no_would_block(self):
        names = [d['MetricName'] for d in self._data('shadow', 'strict')]

        assert 'ReleaseDispatchRefused' in names
        assert 'ReleaseDispatchWouldBlock' not in names

    def test_would_block_is_also_published_per_mode_without_the_workflow_dimension(self):
        rollups = [
            d for d in self._data('strict', 'shadow')
            if d['MetricName'] == 'ReleaseDispatchWouldBlock'
            and [x['Name'] for x in d['Dimensions']] == ['ReleaseDispatchMode']
        ]

        assert len(rollups) == 1
        assert rollups[0]['Dimensions'] == [
            {'Name': 'ReleaseDispatchMode', 'Value': 'shadow'}
        ]

    def test_would_block_keeps_its_per_workflow_series(self):
        per_workflow = [
            d for d in self._data('strict', 'shadow')
            if d['MetricName'] == 'ReleaseDispatchWouldBlock'
            and 'WorkflowId' in [x['Name'] for x in d['Dimensions']]
        ]

        assert len(per_workflow) == 1


class TestRealReaderThroughTheLoader:
    """No patch on the mode reader: the loader must expose it and it must read
    ``RELEASE_GATE_MODE_PARAMETER``, not the shared parameter."""

    @pytest.fixture(autouse=True)
    def _reader(self, monkeypatch):
        import executor
        reader_module = sys.modules[executor.resolve_release_gate_mode.__module__]
        getattr(reader_module, '__reset_release_gate_mode_cache_for_test')()
        monkeypatch.setenv('RELEASE_GATE_MODE_PARAMETER',
                           '/citadel/governance/release-gate/dev')
        monkeypatch.delenv('ORGANIZATIONS_TABLE', raising=False)
        yield
        getattr(reader_module, '__reset_release_gate_mode_cache_for_test')()

    def _gate_with_ssm(self, value, shared_mode='strict'):
        import executor
        names = []
        ssm = MagicMock()

        def _get_parameter(Name, **_kw):
            names.append(Name)
            return {'Parameter': {'Value': value}}

        ssm.get_parameter.side_effect = _get_parameter
        reader_module = sys.modules[executor.resolve_release_gate_mode.__module__]
        hierarchy_module = sys.modules[reader_module.hierarchy.__name__]
        state = MagicMock(enforcement_mode=shared_mode, effective_at=CUTOFF)
        resolution = MagicMock(status=_status('NO_POINTER'), error=None)
        with patch.object(hierarchy_module, '_get_ssm_client', return_value=ssm), \
             patch.object(executor, 'load_governance_state', return_value=state), \
             patch.object(executor, 'resolve_release', return_value=resolution), \
             patch.object(executor, 'AGENT_CONFIG_TABLE', 'fake-agents'), \
             patch.object(executor, '_dynamodb', _agents()), \
             patch.object(executor, '_emit_release_dispatch_metric'):
            result = executor._check_release_gate(RECORD_ID, 'wf-1', 'exec-1', org_id='org-a')
        return result, names

    def test_parameter_shadow_proceeds_although_the_shared_mode_is_strict(self):
        result, names = self._gate_with_ssm('shadow')

        assert result == (False, None)
        assert names == ['/citadel/governance/release-gate/dev']

    def test_parameter_strict_refuses_although_the_shared_mode_is_shadow(self):
        result, _ = self._gate_with_ssm('strict', shared_mode='shadow')

        assert result == (True, 'no_release_resolvable')
