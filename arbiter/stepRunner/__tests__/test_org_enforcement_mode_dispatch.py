"""Per-organisation enforcement mode at the step runner's dispatch gates.

CIT-217 slice 2. The record-approval gate reads the mode through
``load_governance_state`` and passes the execution's organisation, so the mode
is the stricter of the deployment mode and the org override, and an unresolved
org uses the deployment mode. The release gate has its own mode (CIT-734) and
asks ``resolve_release_gate_mode`` for the same organisation.
"""
import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(__file__), '..'))

from unittest.mock import MagicMock, patch

import pytest

NODE = {'id': 'n0', 'agentId': 'agent-A', 'data': {}}


def _org_aware_loader(deployment='shadow', tightened_orgs=('acme',)):
    """Stand-in for hierarchy.load_governance_state: the org override tightens."""
    def _load(registry_id=None, org_id=None, **_kw):
        mode = 'strict' if org_id in tightened_orgs else deployment
        return MagicMock(enforcement_mode=mode, effective_at=None)
    return MagicMock(side_effect=_load)


@pytest.fixture(autouse=True)
def _clean_env():
    saved = {}
    keys = (
        'RELEASE_DISPATCH_ENVIRONMENT', 'RELEASE_DEFAULT_ORG_ID',
        'WORKER_QUEUE_URL', 'AGENT_CONFIG_TABLE',
    )
    for key in keys:
        saved[key] = os.environ.pop(key, None)
    os.environ['WORKER_QUEUE_URL'] = 'https://sqs.fake/worker-queue'
    os.environ['AGENT_CONFIG_TABLE'] = 'fake-agent-table'
    yield
    for key, value in saved.items():
        if value is not None:
            os.environ[key] = value
        else:
            os.environ.pop(key, None)


def _agent_table(status='DRAFT'):
    table = MagicMock()
    table.get_item.return_value = {
        'Item': {'agentId': 'agent-A', 'registryStatus': status},
    }
    dynamodb = MagicMock()
    dynamodb.Table.return_value = table
    return dynamodb


class TestApprovalGate:
    def test_org_tightened_to_strict_refuses_under_a_shadow_deployment(self):
        import executor
        loader = _org_aware_loader()

        with patch.object(executor, 'load_governance_state', loader), \
             patch.object(executor, '_dynamodb', _agent_table()), \
             patch.object(executor, '_emit_approval_dispatch_metric') as metric:
            refused, reason = executor._check_approval_gate(
                'agent-A', 'wf-1', 'exec-1', org_id='acme',
            )

        assert refused is True
        assert reason == 'approval_absent:DRAFT'
        assert metric.call_args.kwargs['mode'] == 'strict'
        loader.assert_called_once_with(org_id='acme')

    def test_unresolved_org_uses_the_deployment_mode(self):
        import executor
        loader = _org_aware_loader()

        with patch.object(executor, 'load_governance_state', loader), \
             patch.object(executor, '_dynamodb', _agent_table()), \
             patch.object(executor, '_emit_approval_dispatch_metric') as metric:
            refused, _reason = executor._check_approval_gate('agent-A', 'wf-1', 'exec-1')

        assert refused is False
        assert metric.call_args.kwargs['mode'] == 'shadow'
        loader.assert_called_once_with()

    def test_an_org_that_is_not_tightened_keeps_the_deployment_mode(self):
        import executor

        with patch.object(executor, 'load_governance_state', _org_aware_loader()), \
             patch.object(executor, '_dynamodb', _agent_table()), \
             patch.object(executor, '_emit_approval_dispatch_metric'):
            refused, _reason = executor._check_approval_gate(
                'agent-A', 'wf-1', 'exec-1', org_id='other-org',
            )

        assert refused is False


class TestReleaseGate:
    """The release gate's mode comes from ``resolve_release_gate_mode`` (CIT-734),
    which applies the organisation override itself. The shared state is still
    loaded for the cutoff. The mode reader's own rules are pinned in
    ``arbiter/governance/__tests__/test_release_gate_mode.py``."""

    def test_strict_refuses_when_the_execution_has_no_org_to_read_pointers_for(self):
        import executor
        loader = _org_aware_loader(deployment='shadow')
        os.environ['RELEASE_DISPATCH_ENVIRONMENT'] = 'PROD'

        with patch.object(executor, 'load_governance_state', loader), \
             patch.object(executor, 'resolve_release_gate_mode',
                          return_value='strict') as gate_mode, \
             patch.object(executor, 'resolve_release') as resolve, \
             patch.object(executor, '_emit_release_dispatch_metric') as metric:
            refused, reason = executor._check_release_gate('agent-A', 'wf-1', 'exec-1')

        assert (refused, reason) == (True, 'release_org_unconfigured')
        assert metric.call_args.kwargs['mode'] == 'strict'
        gate_mode.assert_called_once_with(None)
        resolve.assert_not_called()

    def test_unresolved_org_uses_the_release_gate_mode_without_an_override(self):
        import executor
        loader = _org_aware_loader(deployment='strict')
        os.environ['RELEASE_DISPATCH_ENVIRONMENT'] = 'PROD'

        with patch.object(executor, 'load_governance_state', loader), \
             patch.object(executor, 'resolve_release_gate_mode',
                          return_value='shadow') as gate_mode, \
             patch.object(executor, 'resolve_release'), \
             patch.object(executor, '_emit_release_dispatch_metric') as metric:
            refused, _reason = executor._check_release_gate('agent-A', 'wf-1', 'exec-1')

        assert refused is False
        assert metric.call_args.kwargs['mode'] == 'shadow'
        gate_mode.assert_called_once_with(None)
        loader.assert_called_once_with()

    def test_the_release_gate_mode_is_read_for_the_execution_org(self):
        import executor
        os.environ['RELEASE_DISPATCH_ENVIRONMENT'] = 'PROD'

        with patch.object(executor, 'load_governance_state', _org_aware_loader()), \
             patch.object(executor, 'resolve_release_gate_mode',
                          return_value='strict') as gate_mode, \
             patch.object(executor, 'resolve_release') as resolve, \
             patch.object(executor, '_emit_release_dispatch_metric'):
            resolve.return_value = MagicMock(status=MagicMock(name='RESOLVED'))
            try:
                executor._check_release_gate('agent-A', 'wf-1', 'exec-1', org_id='acme')
            except Exception:  # noqa: BLE001 - only the mode lookup matters here
                pass

        gate_mode.assert_called_once_with('acme')

    def test_the_pointer_lookup_uses_the_execution_org_not_the_default_release_org(self):
        import executor
        os.environ['RELEASE_DISPATCH_ENVIRONMENT'] = 'PROD'
        os.environ['RELEASE_DEFAULT_ORG_ID'] = 'Default'

        with patch.object(executor, 'load_governance_state', _org_aware_loader()), \
             patch.object(executor, 'resolve_release_gate_mode', return_value='shadow'), \
             patch.object(executor, 'resolve_release') as resolve, \
             patch.object(executor, '_emit_release_dispatch_metric'):
            resolve.return_value = MagicMock(status=MagicMock(name='RESOLVED'))
            try:
                executor._check_release_gate('agent-A', 'wf-1', 'exec-1', org_id='acme')
            except Exception:  # noqa: BLE001 - only the lookup arguments matter here
                pass

        assert resolve.call_args.kwargs['org_id'] == 'acme'


class TestInvokeNodeThreadsTheOrg:
    def test_invoke_node_passes_the_execution_org_to_both_gates(self):
        import executor

        with patch.object(executor, '_executions_table', MagicMock()), \
             patch.object(executor, 'events', MagicMock()), \
             patch.object(executor, '_get_sqs_client', return_value=MagicMock()), \
             patch.object(executor, '_check_release_gate',
                          return_value=(False, None)) as release, \
             patch.object(executor, '_check_approval_gate',
                          return_value=(False, None)) as approval:
            executor.invoke_node(
                'exec-1', 'wf-1', NODE, {'k': 'v'}, {'cfg': 1}, org_id='acme',
            )

        assert release.call_args.kwargs['org_id'] == 'acme'
        assert approval.call_args.kwargs['org_id'] == 'acme'

    def test_invoke_node_with_a_tightened_org_refuses_an_unapproved_agent(self):
        import executor

        with patch.object(executor, '_executions_table', MagicMock()), \
             patch.object(executor, 'events', MagicMock()), \
             patch.object(executor, '_get_sqs_client', return_value=MagicMock()) as sqs, \
             patch.object(executor, '_check_release_gate', return_value=(False, None)), \
             patch.object(executor, 'load_governance_state', _org_aware_loader()), \
             patch.object(executor, '_dynamodb', _agent_table()), \
             patch.object(executor, '_emit_approval_dispatch_metric'), \
             patch.object(executor, 'handle_node_failure') as fail:
            executor.invoke_node(
                'exec-1', 'wf-1', NODE, {'k': 'v'}, {'cfg': 1}, org_id='acme',
            )

        sqs.return_value.send_message.assert_not_called()
        fail.assert_called_once_with('exec-1', 'n0', 'approval_absent:DRAFT')
