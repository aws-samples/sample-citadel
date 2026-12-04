"""CIT-031 commit 2 — worker-parent half of the approval policy gate.

* the governance snapshot carries the organisation's policies to the
  credential-less child (and records a load failure instead of hiding it);
* ``APPROVAL_POLICIES_TABLE`` unset skips the phase end to end: no env flag, no
  snapshot key, no gate in the child;
* execution-scope approvals reach the child with the node's call approvals;
* ``worker-tool-policy`` findings that say ``would_*`` are counted as the
  ``ApprovalPolicyWouldBlock`` metric when the outbox is drained;
* ``agent_runner`` builds the gate and hands it, with the approved keys, to
  the governance evaluator.
"""

from __future__ import annotations

import os as _o
import sys as _s

_s.path.insert(0, _o.path.dirname(_o.path.abspath(__file__)))  # noqa: E402
from _popen_compat import patch_subprocess_run  # noqa: E402

import json  # noqa: E402
import pickle  # noqa: E402
import sys  # noqa: E402
from unittest.mock import MagicMock, patch  # noqa: E402

import pytest  # noqa: E402

_WORKER_DIR = _o.path.abspath(_o.path.join(_o.path.dirname(__file__), '..'))
if _WORKER_DIR not in sys.path:
    sys.path.insert(0, _WORKER_DIR)

from governance.models import ArbitrationDecision, GovernanceFinding  # noqa: E402

import constitution_gate  # noqa: E402
from constitution_gate import (  # noqa: E402
    OutboxIdentity,
    drain_findings_outbox,
    prepare_governance_snapshot,
)
from test_constitution_gate_scope_and_snapshot import _state  # noqa: E402

K1 = 'a' * 64
K2 = 'b' * 64
ROWS = [
    {
        'orgId': 'org-1',
        'policyId': 'p1',
        'version': 1,
        'enabled': True,
        'priority': 500,
        'selector': {'agentId': '*', 'toolName': 'shell', 'riskClass': '*'},
        'action': 'deny',
    }
]


def _snapshot(tmp_path, **kw):
    return prepare_governance_snapshot(
        execution_id='exec-1',
        registry_id=None,
        org_id=kw.pop('org_id', 'org-1'),
        load_state_fn=lambda registry_id=None, org_id=None: _state(),
        execution_lookup_fn=lambda _e: {'executionId': 'exec-1', 'status': 'running'},
        directory=str(tmp_path),
        **kw,
    )


def _payload(path):
    with open(path, 'rb') as fh:
        return pickle.loads(fh.read())


# ---------------------------------------------------------------------------
# snapshot
# ---------------------------------------------------------------------------
class TestSnapshotCarriesPolicies:
    def test_rows_are_written_next_to_the_state(self, tmp_path):
        data = _payload(_snapshot(tmp_path, load_policies_fn=lambda org: ROWS))
        assert data['approval_policies'] == ROWS
        assert 'approval_policies_error' not in data

    def test_the_loader_receives_the_execution_org(self, tmp_path):
        seen = []
        _snapshot(
            tmp_path,
            org_id='org-9',
            load_policies_fn=lambda org: seen.append(org) or [],
        )
        assert seen == ['org-9']

    def test_none_means_the_phase_is_skipped_and_the_key_is_absent(self, tmp_path):
        data = _payload(_snapshot(tmp_path, load_policies_fn=lambda org: None))
        assert 'approval_policies' not in data
        assert 'approval_policies_error' not in data

    def test_a_load_failure_is_recorded_and_the_snapshot_still_written(self, tmp_path):
        def boom(_org):
            raise RuntimeError('ddb down')

        path = _snapshot(tmp_path, load_policies_fn=boom)
        data = _payload(path)
        assert data['approval_policies_error'] is True
        assert 'approval_policies' not in data
        assert (
            data['state'] is not None
        )  # the constitution gate still gets its evidence

    def test_the_default_loader_skips_when_the_table_env_is_unset(
        self, tmp_path, monkeypatch
    ):
        monkeypatch.delenv('APPROVAL_POLICIES_TABLE', raising=False)
        data = _payload(_snapshot(tmp_path))
        assert 'approval_policies' not in data
        assert 'approval_policies_error' not in data

    def test_the_default_loader_reads_the_store_when_the_env_is_set(
        self, tmp_path, monkeypatch
    ):
        monkeypatch.setenv('APPROVAL_POLICIES_TABLE', 'policies')
        import governance.approval_policy_store as store

        monkeypatch.setattr(store, 'load_org_policies', lambda org, **kw: ROWS)
        assert _payload(_snapshot(tmp_path))['approval_policies'] == ROWS


# ---------------------------------------------------------------------------
# env flag for the child
# ---------------------------------------------------------------------------
class TestSubprocessEnvFlag:
    def test_flag_is_set_when_enabled(self):
        from worker_governance import build_subprocess_env

        assert (
            build_subprocess_env({}, approval_policies_enabled=True)[
                'CITADEL_APPROVAL_POLICIES'
            ]
            == '1'
        )

    def test_flag_is_absent_by_default(self):
        from worker_governance import build_subprocess_env

        assert 'CITADEL_APPROVAL_POLICIES' not in build_subprocess_env({})
        assert 'CITADEL_APPROVAL_POLICIES' not in build_subprocess_env(
            {}, approval_policies_enabled=False
        )


def _fresh_index():
    sys.modules.pop('index', None)
    import index

    return index


# Load the worker once at import so the root conftest's governance-mode pin
# (which patches the already-loaded hierarchy module) applies to every test
# here, whichever one runs first.
_fresh_index()


NODE_MESSAGE = {
    'message_type': 'workflow_node',
    'execution_id': 'exec-1',
    'node_id': 'n0',
    'workflow_id': 'wf-1',
    'agent_id': 'agent-A',
    'input': {'taskDetails': 'x'},
    'configuration': {},
}
_NODE_ENV = {
    'AGENT_CONFIG_TABLE': 'test-table',
    'AGENT_BUCKET_NAME': 'test-bucket',
    'COMPLETION_BUS_NAME': 'citadel-agents-test',
    'EXECUTIONS_TABLE': 'citadel-executions-test',
}


def _run_node(index, *, capture_env):
    table, events = MagicMock(), MagicMock()
    events.put_events.return_value = {'FailedEntryCount': 0}
    result = MagicMock(returncode=0, stdout=json.dumps({'response': 'r'}), stderr='')
    resource = MagicMock()
    resource.Table.return_value = table
    with patch('boto3.resource', return_value=resource), patch(
        'boto3.client', return_value=events
    ), patch.object(
        index,
        'load_config_from_dynamodb',
        return_value={'config': {'filename': 'agent.py', 'credentialMode': 'none'}},
    ), patch.object(
        index, 'get_scoped_credentials', return_value=None
    ), patch.object(
        index, 'load_file_from_s3_into_tmp'
    ), patch_subprocess_run(
        return_value=result
    ) as run:
        index.process_event(dict(NODE_MESSAGE), {})
    capture_env.update(run.call_args.kwargs.get('env', {}))


class TestNodeDispatchSetsTheFlag:
    def test_flag_present_when_the_table_is_configured(self):
        env: dict = {}
        with patch.dict(
            'os.environ', {**_NODE_ENV, 'APPROVAL_POLICIES_TABLE': 'policies'}
        ):
            _run_node(_fresh_index(), capture_env=env)
        assert env['CITADEL_APPROVAL_POLICIES'] == '1'

    def test_flag_absent_when_the_table_is_not_configured(self):
        env: dict = {}
        with patch.dict('os.environ', _NODE_ENV):
            os_env = _o.environ
            os_env.pop('APPROVAL_POLICIES_TABLE', None)
            _run_node(_fresh_index(), capture_env=env)
        assert 'CITADEL_APPROVAL_POLICIES' not in env


# ---------------------------------------------------------------------------
# approved keys: node calls plus execution-scope tools
# ---------------------------------------------------------------------------
class TestApprovedKeysIncludeExecutionScope:
    def _read(self, item):
        table = MagicMock()
        table.get_item.return_value = {'Item': item}
        with patch.dict('os.environ', _NODE_ENV):
            index = _fresh_index()
            with patch.object(index, '_get_dynamodb') as ddb:
                ddb.return_value.Table.return_value = table
                return index._read_approved_tool_calls('exec-1', 'n0'), table

    def test_execution_scope_tool_keys_are_returned_with_the_node_keys(self):
        keys, _ = self._read(
            {
                'nodeResults': {'n0': {'toolApprovals': {K1: {}}}},
                'toolApprovalsExecution': {K2: {}},
            }
        )
        assert sorted(keys) == [K1, K2]

    def test_execution_scope_alone_is_enough(self):
        keys, _ = self._read({'toolApprovalsExecution': {K2: {}}})
        assert keys == [K2]

    def test_the_projection_names_both_attributes(self):
        _, table = self._read({'toolApprovalsExecution': {K2: {}}})
        kwargs = table.get_item.call_args.kwargs
        assert 'toolApprovalsExecution' in json.dumps(kwargs)
        assert kwargs['ConsistentRead'] is True

    def test_malformed_execution_keys_are_dropped(self):
        keys, _ = self._read({'toolApprovalsExecution': {'junk': {}, K2: {}}})
        assert keys == [K2]

    def test_a_duplicate_key_appears_once(self):
        keys, _ = self._read(
            {
                'nodeResults': {'n0': {'toolApprovals': {K1: {}}}},
                'toolApprovalsExecution': {K1: {}},
            }
        )
        assert keys == [K1]


# ---------------------------------------------------------------------------
# would-block metric on drain
# ---------------------------------------------------------------------------
_IDENTITY = OutboxIdentity(
    workflow_id='exec-1',
    org_id='org-1',
    agent_id='agent-A',
    run_id='run-1',
    node_id='n0',
)


def _policy_finding(
    reason, decision=ArbitrationDecision.DENY, scope='worker-tool-policy'
):
    return GovernanceFinding.create(
        workflow_id='exec-1',
        decision=decision,
        requesting_agent='agent-A',
        target_agent='tool:shell',
        reason=reason,
        scope_evaluated=scope,
        contract_evaluated='approval-policy:p1@v1',
    )


def _drain(tmp_path, findings, capsys):
    from governance.ledger import _serialize_finding

    path = tmp_path / 'outbox.jsonl'
    path.write_text(''.join(json.dumps(_serialize_finding(f)) + '\n' for f in findings))
    write = MagicMock()
    result = drain_findings_outbox(
        str(path), identity=_IDENTITY, write_finding_fn=write
    )
    emf = [
        json.loads(line)
        for line in capsys.readouterr().out.splitlines()
        if line.startswith('{') and 'ApprovalPolicyWouldBlock' in line
    ]
    return result, write, emf


class TestWouldBlockMetric:
    def test_would_findings_are_counted_and_emitted(self, tmp_path, capsys):
        result, write, emf = _drain(
            tmp_path,
            [
                _policy_finding('would_deny:p1:shell'),
                _policy_finding(
                    'would_require_approval:p1:shell',
                    ArbitrationDecision.REQUIRE_APPROVAL,
                ),
                _policy_finding('policy_deny:p1:shell'),
            ],
            capsys,
        )
        assert result.policy_would_block == 2
        assert write.call_count == 3
        assert emf[0]['ApprovalPolicyWouldBlock'] == 2

    def test_no_would_findings_emits_nothing(self, tmp_path, capsys):
        result, _, emf = _drain(
            tmp_path, [_policy_finding('policy_deny:p1:shell')], capsys
        )
        assert result.policy_would_block == 0
        assert emf == []

    def test_other_scopes_with_a_would_prefix_are_not_counted(self, tmp_path, capsys):
        result, _, emf = _drain(
            tmp_path,
            [_policy_finding('would_deny:x', scope='worker-tool-dispatch')],
            capsys,
        )
        assert result.policy_would_block == 0 and emf == []

    def test_the_metric_name_matches_the_shared_contract(self):
        from common import metrics_constants as mc
        import emf_metrics

        assert mc.METRIC_APPROVAL_POLICY_WOULD_BLOCK == 'ApprovalPolicyWouldBlock'
        assert (
            emf_metrics.METRIC_APPROVAL_POLICY_WOULD_BLOCK
            == mc.METRIC_APPROVAL_POLICY_WOULD_BLOCK
        )


# ---------------------------------------------------------------------------
# agent_runner wiring
# ---------------------------------------------------------------------------
class TestAgentRunnerWiring:
    def test_no_gate_without_the_flag(self, monkeypatch):
        import agent_runner

        monkeypatch.delenv('CITADEL_APPROVAL_POLICIES', raising=False)
        assert agent_runner._build_approval_policy_gate('agent-1', set()) is None

    def test_no_gate_without_an_execution(self, monkeypatch):
        """The supervisor task path has no node to park and no snapshot."""
        import agent_runner

        monkeypatch.setenv('CITADEL_APPROVAL_POLICIES', '1')
        monkeypatch.delenv('CITADEL_EXECUTION_ID', raising=False)
        assert agent_runner._build_approval_policy_gate('agent-1', set()) is None

    def test_gate_is_built_when_flag_and_execution_are_present(self, monkeypatch):
        import agent_runner

        monkeypatch.setenv('CITADEL_APPROVAL_POLICIES', '1')
        monkeypatch.setenv('CITADEL_EXECUTION_ID', 'exec-1')
        assert agent_runner._build_approval_policy_gate('agent-1', {K1}) is not None

    def test_install_hands_the_gate_and_keys_to_the_evaluator(self, monkeypatch):
        strands = pytest.importorskip('strands')
        import agent_runner

        sentinel = object()
        monkeypatch.setenv('CITADEL_AGENT_ID', 'agent-1')
        monkeypatch.setenv('CITADEL_APPROVED_TOOL_CALLS', json.dumps([K1]))
        monkeypatch.delenv('CITADEL_EXECUTION_ID', raising=False)
        monkeypatch.delenv('CITADEL_NODE_ID', raising=False)
        seen = {}
        monkeypatch.setattr(
            agent_runner,
            '_build_approval_policy_gate',
            lambda agent_id, keys: seen.update(agent=agent_id, keys=keys) or sentinel,
        )
        monkeypatch.setattr(agent_runner, '_build_constitution_gate', lambda _a: None)
        monkeypatch.setattr(agent_runner, '_build_tool_breaker', lambda *_a: None)
        original = strands.Agent
        fake = MagicMock()
        try:
            with patch('governance_tool_hook.GovernanceEvaluator', fake):
                agent_runner._install_tool_call_hooks()
        finally:
            strands.Agent = original
        assert fake.call_args.kwargs['approval_policy_gate'] is sentinel
        assert seen == {'agent': 'agent-1', 'keys': {K1}}
