"""CIT-031 commit 2 — worker-parent half of the approval policy gate.

* the governance snapshot carries the organisation's policies to the
  credential-less child (and records a load failure instead of hiding it);
* ``APPROVAL_POLICIES_TABLE`` unset skips the phase end to end: no env flag, no
  snapshot key, no gate in the child;
* execution-scope approvals reach the child with the node's call approvals;
* ``worker-tool-policy`` findings that say ``would_*`` are counted as the
  ``ApprovalPolicyWouldBlock`` metric when the outbox is drained;
* ``agent_runner`` builds the gate and hands it, with the approved keys, to
  the governance evaluator;
* the supervisor task path (CIT-628) has no snapshot or in-child gate, so the
  parent turns deny / require_approval policy matches into denied tools in
  strict mode, only logs and counts them in shadow / permissive, and refuses
  the dispatch when the policy read fails.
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

import constitution_gate  # noqa: E402
import governance.ledger as ledger  # noqa: E402
from governance.models import ArbitrationDecision, GovernanceFinding  # noqa: E402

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
# What the parent writes for ROWS: the defaults filled in, no description (CIT-679).
WRITTEN_ROWS = [{**ROWS[0], 'cache': 'call', 'approverRole': 'architect'}]


def _snapshot(tmp_path, **kw):
    return constitution_gate.prepare_governance_snapshot(
        execution_id='exec-1',
        registry_id=None,
        agent_id='agent-1',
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
        assert data['approval_policies'] == WRITTEN_ROWS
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
        assert _payload(_snapshot(tmp_path))['approval_policies'] == WRITTEN_ROWS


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
_IDENTITY = constitution_gate.OutboxIdentity(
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
    path = tmp_path / 'outbox.jsonl'
    path.write_text(''.join(json.dumps(ledger._serialize_finding(f)) + '\n' for f in findings))
    write = MagicMock()
    result = constitution_gate.drain_findings_outbox(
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


# ---------------------------------------------------------------------------
# supervisor task path (CIT-628)
# ---------------------------------------------------------------------------
_SUP_EVENT = {
    'orchestration_id': 'orch-1',
    'agent_use_id': 'use-1',
    'agent_input': {'x': 1},
    'node': 'agent-A',
    'orgId': 'org-1',
}
_SUP_ENV = {
    'AGENT_CONFIG_TABLE': 'test-table',
    'AGENT_BUCKET_NAME': 'test-bucket',
    'COMPLETION_BUS_NAME': 'citadel-agents-test',
    'APPROVAL_POLICIES_TABLE': 'policies',
}


def _row(
    policy_id, tool, action, *, agent='*', arg_match=None, org='org-1', risk='*'
):
    selector = {'agentId': agent, 'toolName': tool, 'riskClass': risk}
    if arg_match is not None:
        selector['argMatch'] = arg_match
    return {
        'orgId': org,
        'policyId': policy_id,
        'version': 3,
        'enabled': True,
        'priority': 500,
        'selector': selector,
        'action': action,
    }


class _State:
    def __init__(self, mode):
        self.enforcement_mode = mode


def _run_supervisor(
    rows=None,
    *,
    mode='strict',
    tools=('safe_tool', 'shell'),
    load_error=None,
    write_error=None,
    table=True,
    env_extra=None,
):
    """Run the supervisor path once. Returns (outcome dict)."""
    env = dict(_SUP_ENV)
    if not table:
        env.pop('APPROVAL_POLICIES_TABLE')
    env.update(env_extra or {})
    written: list = []

    def _write(finding):
        if write_error is not None:
            raise write_error
        written.append(finding)

    def _load_policies(org):
        if load_error is not None:
            raise load_error
        return rows

    agent = {
        'agentId': 'agent-A',
        'orgId': 'org-1',
        'config': json.dumps(
            {
                'tools': list(tools),
                'filename': 'agent.py',
                'description': 'd',
                'credentialMode': 'none',
            }
        )
    }
    out: dict = {'written': written, 'error': None}
    with patch.dict('os.environ', env), patch.dict(
        'os.environ', {}, clear=False
    ):
        if not table:
            _o.environ.pop('APPROVAL_POLICIES_TABLE', None)
        index = _fresh_index()
        with patch.object(
            constitution_gate, '_default_load_policies', side_effect=_load_policies
        ) as loader, patch.object(
            constitution_gate,
            '_default_load_state',
            side_effect=lambda **kw: _State(mode),
        ), patch.object(ledger, 'write_finding', side_effect=_write), patch.object(
            index, 'load_config_from_dynamodb', return_value=agent
        ), patch.object(
            index, 'get_scoped_credentials', return_value=None
        ), patch.object(
            index, 'load_file_from_s3_into_tmp'
        ), patch.object(
            index, 'run_agent_in_subprocess', return_value='ok'
        ) as run, patch.object(
            index, 'post_task_complete'
        ) as post, patch.object(
            index, 'build_subprocess_env', wraps=index.build_subprocess_env
        ) as build, patch.object(
            index, 'TOOLS_CONFIG_TABLE', 'fake-tools-table'
        ), patch.object(
            index, 'load_tool_configs', return_value=[]
        ), patch(
            'emf_metrics.emit_count'
        ) as emit:
            try:
                index.process_event(dict(_SUP_EVENT), {})
            except Exception as exc:  # noqa: BLE001 — the test asserts on the type
                out['error'] = exc
            out.update(loader=loader, run=run, post=post, build=build, emit=emit)
            if build.call_args is not None:
                out['denied'] = set(build.call_args.kwargs.get('denied_tools') or [])
                out['build_kwargs'] = build.call_args.kwargs
    return out


class TestSupervisorPathPolicies:
    def test_deny_policy_puts_the_tool_in_denied_tools(self):
        out = _run_supervisor([_row('p-deny', 'shell', 'deny')])
        assert out['error'] is None
        assert 'shell' in out['denied']
        assert 'safe_tool' not in out['denied']

    def test_require_approval_is_denied_in_strict(self):
        out = _run_supervisor([_row('p-req', 'shell', 'require_approval')])
        assert out['error'] is None
        assert 'shell' in out['denied']

    def test_one_worker_tool_policy_finding_per_match(self):
        out = _run_supervisor(
            [_row('p-deny', 'shell', 'deny'), _row('p-req', 'safe_tool', 'require_approval')]
        )
        findings = out['written']
        assert sorted(f.target_agent for f in findings) == ['tool:safe_tool', 'tool:shell']
        for f in findings:
            assert f.scope_evaluated == 'worker-tool-policy'
            assert f.reason.startswith('supervisor_path_policy:')
            assert f.workflow_id == 'orch-1'
            assert f.org_id == 'org-1'
        by_tool = {f.target_agent: f for f in findings}
        assert by_tool['tool:shell'].decision == ArbitrationDecision.DENY
        assert (
            by_tool['tool:safe_tool'].decision == ArbitrationDecision.REQUIRE_APPROVAL
        )

    def test_the_subprocess_is_not_given_the_in_child_gate_flag(self):
        out = _run_supervisor([_row('p-deny', 'shell', 'deny')])
        assert not out['build_kwargs'].get('approval_policies_enabled')

    def test_shadow_logs_and_counts_but_denies_nothing(self, capsys):
        out = _run_supervisor([_row('p-deny', 'shell', 'deny')], mode='shadow')
        assert out['error'] is None
        assert 'shell' not in out['denied']
        assert out['written'] == []
        out['emit'].assert_called_once()
        assert out['emit'].call_args.args == ('ApprovalPolicyWouldBlock', 1)
        assert '"outcome": "would_block"' in capsys.readouterr().out

    def test_permissive_logs_and_counts_but_denies_nothing(self):
        out = _run_supervisor(
            [_row('p-req', 'shell', 'require_approval')], mode='permissive'
        )
        assert 'shell' not in out['denied']
        assert out['written'] == []
        assert out['emit'].call_args.args == ('ApprovalPolicyWouldBlock', 1)

    def test_unrecognised_mode_is_treated_as_strict(self):
        out = _run_supervisor([_row('p-deny', 'shell', 'deny')], mode='whatever')
        assert 'shell' in out['denied']

    def test_policy_read_failure_refuses_the_dispatch(self):
        from credential_guard import CredentialRefusal

        out = _run_supervisor(load_error=RuntimeError('ddb down'))
        assert isinstance(out['error'], CredentialRefusal)
        assert out['error'].reason == 'APPROVAL_POLICIES_UNAVAILABLE'
        out['run'].assert_not_called()
        out['post'].assert_called_once()
        assert 'Task refused' in out['post'].call_args.args[0]

    def test_policy_read_failure_refuses_in_shadow_too_and_writes_a_finding(self):
        from credential_guard import CredentialRefusal

        out = _run_supervisor(load_error=RuntimeError('ddb down'), mode='shadow')
        assert isinstance(out['error'], CredentialRefusal)
        out['run'].assert_not_called()
        assert [f.reason for f in out['written']] == [
            'credential_refusal_fail_closed:APPROVAL_POLICIES_UNAVAILABLE'
        ]

    def test_a_policy_finding_that_cannot_be_written_refuses_the_dispatch(self):
        from credential_guard import CredentialRefusal

        out = _run_supervisor(
            [_row('p-deny', 'shell', 'deny')], write_error=RuntimeError('ledger down')
        )
        assert isinstance(out['error'], CredentialRefusal)
        assert out['error'].reason == 'APPROVAL_POLICIES_UNAVAILABLE'
        out['run'].assert_not_called()

    def test_table_unset_skips_the_phase(self):
        out = _run_supervisor([_row('p-deny', 'shell', 'deny')], table=False)
        assert out['error'] is None
        out['loader'].assert_not_called()
        assert 'shell' not in out['denied']
        assert out['written'] == []

    def test_no_matching_policy_changes_nothing(self):
        out = _run_supervisor([])
        assert out['error'] is None
        assert not out['denied']
        assert out['written'] == []

    def test_auto_approve_policy_denies_nothing(self):
        out = _run_supervisor([_row('p-ok', 'shell', 'auto_approve')])
        assert 'shell' not in out['denied']
        assert out['written'] == []

    def test_a_policy_for_another_agent_does_not_apply(self):
        out = _run_supervisor([_row('p-b', 'shell', 'deny', agent='agent-B')])
        assert 'shell' not in out['denied']

    def test_a_policy_for_this_agent_applies(self):
        out = _run_supervisor([_row('p-a', 'shell', 'deny', agent='agent-A')])
        assert 'shell' in out['denied']

    def test_a_disabled_policy_is_ignored(self):
        row = _row('p-off', 'shell', 'deny')
        row['enabled'] = False
        out = _run_supervisor([row])
        assert 'shell' not in out['denied']

    def test_another_orgs_policy_is_ignored(self):
        out = _run_supervisor([_row('p-x', 'shell', 'deny', org='org-2')])
        assert 'shell' not in out['denied']

    def test_argument_conditions_over_block(self):
        row = _row(
            'p-arg',
            'shell',
            'deny',
            arg_match=[{'path': 'command', 'op': 'prefix', 'value': 'rm '}],
        )
        out = _run_supervisor([row])
        assert 'shell' in out['denied']

    def test_a_glob_selector_covers_a_declared_tool(self):
        out = _run_supervisor(
            [_row('p-glob', 'aws_*', 'deny')], tools=('aws_s3_delete', 'safe_tool')
        )
        assert out['denied'] == {'aws_s3_delete'}

    def test_an_exact_policy_tool_the_agent_does_not_declare_is_still_denied(self):
        out = _run_supervisor([_row('p-sh', 'python_repl', 'deny')])
        assert 'python_repl' in out['denied']

    def test_a_more_specific_auto_approve_does_not_lift_a_deny(self):
        out = _run_supervisor(
            [
                _row('p-deny', 'shell', 'deny'),
                _row('p-ok', 'shell', 'auto_approve', agent='agent-A'),
            ]
        )
        assert 'shell' in out['denied']

    def test_a_deny_star_with_auto_approve_exceptions_denies_every_declared_tool(self):
        # RR-12 / docs/GOVERNANCE_POLICY_MODEL.md 9.3: the policy author's trap.
        out = _run_supervisor(
            [
                _row('p-all', '*', 'deny'),
                _row('p-ok-shell', 'shell', 'auto_approve', agent='agent-A'),
                _row('p-ok-safe', 'safe_tool', 'auto_approve', agent='agent-A'),
            ],
            tools=('shell', 'safe_tool', 'other_tool'),
        )
        assert out['denied'] == {'shell', 'safe_tool', 'other_tool'}

    def test_only_the_covered_tools_are_denied(self):
        out = _run_supervisor(
            [_row('p-deny', 'shell', 'deny')], tools=('safe_tool', 'shell')
        )
        assert out['denied'] == {'shell'}


# ---------------------------------------------------------------------------
# CIT-641: policies the parent cannot enumerate reach the child as selectors
# ---------------------------------------------------------------------------
def _selectors(out):
    """The selector list the child receives, from the env the parent built."""
    extra_env = out['run'].call_args.args[2] or {}
    raw = extra_env.get('DENIED_TOOL_SELECTORS')
    return json.loads(raw) if raw else []


class TestSupervisorPathSelectors:
    def test_a_glob_policy_reaches_the_child_for_an_agent_with_no_tools(self):
        out = _run_supervisor([_row('p-glob', 'delete_*', 'deny')], tools=())
        assert out['error'] is None
        assert [s['policyId'] for s in _selectors(out)] == ['p-glob']
        assert _selectors(out)[0]['toolName'] == 'delete_*'

    def test_a_wildcard_require_approval_org_default_reaches_the_child(self):
        out = _run_supervisor([_row('p-org', '*', 'require_approval')], tools=())
        assert [s['policyId'] for s in _selectors(out)] == ['p-org']

    def test_a_risk_class_deny_reaches_the_child(self):
        out = _run_supervisor([_row('p-risk', '*', 'deny', risk='high')], tools=())
        assert _selectors(out)[0]['riskClass'] == 'high'

    def test_an_exact_policy_reaches_the_child_in_its_authored_spelling(self):
        out = _run_supervisor([_row('p-sp', 'Delete-Records', 'deny')], tools=())
        assert _selectors(out)[0]['toolName'] == 'Delete-Records'

    def test_the_denied_tool_list_still_carries_declared_tools(self):
        out = _run_supervisor([_row('p-sh', 'shell', 'deny')])
        assert 'shell' in out['denied']
        assert [s['policyId'] for s in _selectors(out)] == ['p-sh']

    def test_selectors_are_listed_most_specific_first(self):
        out = _run_supervisor(
            [_row('p-all', '*', 'deny'), _row('p-exact', 'shell', 'deny')], tools=()
        )
        assert [s['policyId'] for s in _selectors(out)] == ['p-exact', 'p-all']

    def test_argument_conditions_are_dropped_so_the_selector_over_blocks(self):
        row = _row(
            'p-arg', 'shell', 'deny',
            arg_match=[{'path': 'command', 'op': 'prefix', 'value': 'rm '}],
        )
        out = _run_supervisor([row], tools=())
        assert [s['policyId'] for s in _selectors(out)] == ['p-arg']
        assert 'argMatch' not in _selectors(out)[0]

    def test_auto_approve_policies_are_not_passed(self):
        out = _run_supervisor([_row('p-ok', '*', 'auto_approve')], tools=())
        assert _selectors(out) == []

    def test_disabled_policies_are_not_passed(self):
        row = _row('p-off', '*', 'deny')
        row['enabled'] = False
        assert _selectors(_run_supervisor([row], tools=())) == []

    def test_a_policy_for_another_agent_is_not_passed(self):
        out = _run_supervisor([_row('p-b', '*', 'deny', agent='agent-B')], tools=())
        assert _selectors(out) == []

    def test_a_policy_for_another_org_is_not_passed(self):
        out = _run_supervisor([_row('p-x', '*', 'deny', org='org-2')], tools=())
        assert _selectors(out) == []

    def test_no_policies_means_no_variable(self):
        out = _run_supervisor([], tools=())
        assert 'DENIED_TOOL_SELECTORS' not in (out['run'].call_args.args[2] or {})

    def test_table_unset_passes_nothing(self):
        out = _run_supervisor([_row('p', '*', 'deny')], tools=(), table=False)
        assert _selectors(out) == []

    @pytest.mark.parametrize('mode', ['shadow', 'permissive'])
    def test_a_non_enforcing_mode_passes_no_selector(self, mode):
        out = _run_supervisor([_row('p-glob', 'aws_*', 'deny')], tools=(), mode=mode)
        assert _selectors(out) == []
        assert out['written'] == []

    @pytest.mark.parametrize('mode', ['shadow', 'permissive'])
    def test_a_non_enforcing_mode_counts_a_glob_policy_as_would_block(self, mode):
        out = _run_supervisor([_row('p-glob', 'aws_*', 'deny')], tools=(), mode=mode)
        out['emit'].assert_called_once()
        assert out['emit'].call_args.args == ('ApprovalPolicyWouldBlock', 1)

    def test_shadow_counts_each_policy_once_when_it_also_matches_a_declared_tool(self):
        out = _run_supervisor(
            [_row('p-sh', 'shell', 'deny'), _row('p-all', '*', 'require_approval')],
            tools=('shell',),
            mode='shadow',
        )
        assert out['emit'].call_args.args == ('ApprovalPolicyWouldBlock', 2)

    def test_shadow_with_no_blocking_policy_emits_nothing(self):
        out = _run_supervisor([_row('p-ok', '*', 'auto_approve')], tools=(), mode='shadow')
        out['emit'].assert_not_called()

    def test_policy_unavailable_still_refuses_before_any_selector_is_built(self):
        from credential_guard import CredentialRefusal

        out = _run_supervisor(load_error=RuntimeError('ddb down'), tools=())
        assert isinstance(out['error'], CredentialRefusal)
        out['run'].assert_not_called()
