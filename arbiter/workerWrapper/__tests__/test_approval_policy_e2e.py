"""CIT-031 commit 2 — approval policies end to end through a real strands agent.

The parent half is real: ``prepare_governance_snapshot`` writes the policies and
mode, ``prepare_findings_outbox`` makes the findings file, and
``drain_findings_outbox`` reads it back.  The child half is real: a strands
``Agent`` with a scripted model runs inside ``agent_runner.main`` with the
composed tool hook installed.  Only AWS is absent.
"""

from __future__ import annotations

import json
import os
import sys
from unittest.mock import MagicMock

import pytest

_WORKER_DIR = os.path.abspath(os.path.join(os.path.dirname(__file__), '..'))
if _WORKER_DIR not in sys.path:
    sys.path.insert(0, _WORKER_DIR)
_TESTS_DIR = os.path.dirname(os.path.abspath(__file__))
if _TESTS_DIR not in sys.path:
    sys.path.insert(0, _TESTS_DIR)

try:
    import strands

    _HAS_STRANDS = True
except ImportError:  # pragma: no cover
    strands = None  # type: ignore[assignment]
    _HAS_STRANDS = False

pytestmark = pytest.mark.skipif(
    not _HAS_STRANDS, reason='strands-agents SDK not installed'
)

from common.approval_requests import tool_scope_key  # noqa: E402
from constitution_gate import (  # noqa: E402
    OutboxIdentity,
    drain_findings_outbox,
    prepare_findings_outbox,
    prepare_governance_snapshot,
    remove_findings_outbox,
    remove_governance_snapshot,
    snapshot_sha256,
)
from governance.hierarchy import GovernanceState  # noqa: E402
from governance_tool_hook import tool_call_key  # noqa: E402
from test_tool_approval_resume import _E2E_MODULE, _run_main  # noqa: E402

A_KEY = tool_call_key('tool_a', {'x': 1})
B_KEY = tool_call_key('tool_b', {'y': 2})


def prow(policy_id, tool, action, **over):
    row = {
        'orgId': 'org-1',
        'policyId': policy_id,
        'version': 1,
        'enabled': True,
        'priority': 500,
        'selector': {'agentId': '*', 'toolName': tool, 'riskClass': '*'},
        'action': action,
        'cache': 'call',
    }
    row.update(over)
    return row


class Harness:
    """Parent-side plumbing for one dispatch."""

    def __init__(self, tmp_path, monkeypatch, runner):
        self.tmp_path, self.monkeypatch, self.runner = tmp_path, monkeypatch, runner
        self.written = MagicMock()

    def dispatch(self, rows, *, mode='strict', approved=None, flag=True):
        state = GovernanceState(enforcement_mode=mode)
        snapshot = prepare_governance_snapshot(
            execution_id='exec-1',
            agent_id='agent-1',
            org_id='org-1',
            load_state_fn=lambda registry_id=None, org_id=None: state,
            execution_lookup_fn=lambda _e: {
                'executionId': 'exec-1',
                'status': 'running',
            },
            load_policies_fn=lambda org: rows,
            directory=str(self.tmp_path),
        )
        outbox = prepare_findings_outbox(directory=str(self.tmp_path))
        mp = self.monkeypatch
        mp.setenv('CITADEL_EXECUTION_ID', 'exec-1')
        mp.setenv('CITADEL_ORG_ID', 'org-1')
        mp.setenv('CITADEL_GOVERNANCE_STATE_FILE', snapshot)
        mp.setenv('CITADEL_GOVERNANCE_STATE_SHA256', snapshot_sha256(snapshot))
        mp.setenv('CITADEL_GOVERNANCE_FINDINGS_OUTBOX', outbox)
        if flag:
            mp.setenv('CITADEL_APPROVAL_POLICIES', '1')
        else:
            mp.delenv('CITADEL_APPROVAL_POLICIES', raising=False)
        if approved:
            mp.setenv('CITADEL_APPROVED_TOOL_CALLS', json.dumps(approved))
        else:
            mp.delenv('CITADEL_APPROVED_TOOL_CALLS', raising=False)
        parsed, code = _run_main(_E2E_MODULE)
        identity = OutboxIdentity(
            workflow_id='wf-1',
            org_id='org-1',
            agent_id='agent-1',
            node_id='',
            allowed_scopes=frozenset(),
        )
        drained = drain_findings_outbox(
            outbox, identity=identity, write_finding_fn=self.written
        )
        remove_findings_outbox(outbox)
        remove_governance_snapshot(snapshot)
        # The deny-list phase writes its own ``worker-tool-handler`` finding per
        # call; these tests assert on the policy findings only.
        findings = [
            c.args[0]
            for c in self.written.call_args_list
            if c.args[0].scope_evaluated == 'worker-tool-policy'
        ]
        return parsed, code, findings, drained

    @staticmethod
    def ran(parsed):
        return json.loads(parsed['response'])['ran']


@pytest.fixture
def harness(tmp_path, monkeypatch):
    import agent_runner

    original_agent = strands.Agent
    monkeypatch.setenv('CITADEL_AGENT_ID', 'agent-1')
    monkeypatch.setenv('CITADEL_WORKFLOW_ID', 'wf-1')
    monkeypatch.setenv('APPROVAL_GATE_ENABLED', 'true')
    monkeypatch.setenv('DENIED_TOOLS', '')
    for var in (
        'CITADEL_NODE_ID',
        'APPROVAL_REQUIRED_TOOLS',
        'CITADEL_EVAL_RUN_ID',
        'ARBITER_GOVERNANCE_BYPASS',
    ):
        monkeypatch.delenv(var, raising=False)
    monkeypatch.setattr(agent_runner, '_build_constitution_gate', lambda _a: None)
    monkeypatch.setattr(agent_runner, '_build_tool_breaker', lambda *_a: None)
    try:
        yield Harness(tmp_path, monkeypatch, agent_runner)
    finally:
        strands.Agent = original_agent


class TestStrict:
    def test_a_require_approval_policy_parks_the_call_and_reports_its_policy(
        self, harness
    ):
        parsed, code, findings, _ = harness.dispatch(
            [
                prow(
                    'p-a',
                    'tool_a',
                    'require_approval',
                    timeoutSeconds=300,
                    approverRole='admin',
                )
            ]
        )
        assert code is None
        call, *_rest = parsed['awaitingApproval']
        assert call['toolName'] == 'tool_a' and call['callKey'] == A_KEY
        assert (
            call['policyId'],
            call['cacheScope'],
            call['approverRole'],
            call['timeoutSeconds'],
        ) == ('p-a', 'call', 'admin', 300)
        assert Harness.ran(parsed) == []  # tool_b is refused by the park latch
        assert [f.reason for f in findings] == ['policy_require_approval:p-a:tool_a']
        assert findings[0].scope_evaluated == 'worker-tool-policy'

    def test_the_approved_call_resumes_and_both_tools_run(self, harness):
        parsed, _, findings, _ = harness.dispatch(
            [prow('p-a', 'tool_a', 'require_approval')],
            approved=[A_KEY],
        )
        assert 'awaitingApproval' not in parsed
        assert Harness.ran(parsed) == [['tool_a', 1], ['tool_b', 2]]
        assert [f.reason for f in findings] == ['policy_approved:p-a:tool_a']

    def test_an_execution_scope_approval_covers_the_tool_with_any_arguments(
        self, harness
    ):
        rows = [prow('p-a', 'tool_a', 'require_approval', cache='execution')]
        parsed, _, _, _ = harness.dispatch(rows, approved=[tool_scope_key('tool_a')])
        assert 'awaitingApproval' not in parsed
        assert Harness.ran(parsed) == [['tool_a', 1], ['tool_b', 2]]

    def test_a_tool_scope_key_does_not_approve_a_call_scope_policy(self, harness):
        rows = [prow('p-a', 'tool_a', 'require_approval', cache='call')]
        parsed, _, _, _ = harness.dispatch(rows, approved=[tool_scope_key('tool_a')])
        assert [c['toolName'] for c in parsed['awaitingApproval']] == ['tool_a']

    def test_a_deny_policy_refuses_that_tool_and_the_rest_of_the_turn_runs(
        self, harness
    ):
        parsed, _, findings, _ = harness.dispatch([prow('p-b', 'tool_b', 'deny')])
        assert 'awaitingApproval' not in parsed
        assert Harness.ran(parsed) == [['tool_a', 1]]
        assert [f.reason for f in findings] == ['policy_deny:p-b:tool_b']

    def test_an_approval_never_lifts_a_deny(self, harness):
        parsed, _, _, _ = harness.dispatch(
            [prow('p-b', 'tool_b', 'deny')], approved=[A_KEY, B_KEY]
        )
        assert Harness.ran(parsed) == [['tool_a', 1]]

    def test_auto_approve_runs_the_call_and_writes_a_permit_finding(self, harness):
        parsed, _, findings, _ = harness.dispatch(
            [prow('p-a', 'tool_a', 'auto_approve')]
        )
        assert Harness.ran(parsed) == [['tool_a', 1], ['tool_b', 2]]
        assert [f.reason for f in findings] == ['policy_auto_approve:p-a:tool_a']

    def test_the_most_specific_policy_wins(self, harness):
        rows = [
            prow('default', '*', 'deny'),
            prow('allow-a', 'tool_*', 'auto_approve'),
            prow('exact-b', 'tool_b', 'deny'),
        ]
        parsed, _, _, _ = harness.dispatch(rows)
        assert Harness.ran(parsed) == [['tool_a', 1]]


class TestNonStrict:
    @pytest.mark.parametrize('mode', ['shadow', 'permissive'])
    def test_would_block_runs_everything_and_counts_the_finding(
        self, harness, mode, capsys
    ):
        parsed, _, findings, drained = harness.dispatch(
            [prow('p-a', 'tool_a', 'require_approval'), prow('p-b', 'tool_b', 'deny')],
            mode=mode,
        )
        assert 'awaitingApproval' not in parsed
        assert Harness.ran(parsed) == [['tool_a', 1], ['tool_b', 2]]
        assert sorted(f.reason for f in findings) == [
            'would_deny:p-b:tool_b',
            'would_require_approval:p-a:tool_a',
        ]
        assert drained.policy_would_block == 2
        assert 'ApprovalPolicyWouldBlock' in capsys.readouterr().out


class TestSkippedAndFailClosed:
    def test_without_the_env_flag_the_phase_is_skipped_entirely(self, harness):
        parsed, _, findings, _ = harness.dispatch(
            [prow('p-a', 'tool_a', 'deny'), prow('p-b', 'tool_b', 'deny')],
            flag=False,
        )
        assert Harness.ran(parsed) == [['tool_a', 1], ['tool_b', 2]]
        assert findings == []

    def test_a_configured_phase_with_no_matching_policy_changes_nothing(self, harness):
        parsed, _, findings, _ = harness.dispatch([prow('other', 'unrelated', 'deny')])
        assert Harness.ran(parsed) == [['tool_a', 1], ['tool_b', 2]]
        assert findings == []

    def test_an_unreadable_policy_set_refuses_every_call_under_strict(
        self, harness, monkeypatch
    ):
        def boom(_org):
            raise RuntimeError('ddb down')

        state = GovernanceState(enforcement_mode='strict')
        snapshot = prepare_governance_snapshot(
            execution_id='exec-1',
            agent_id='agent-1',
            org_id='org-1',
            load_state_fn=lambda registry_id=None, org_id=None: state,
            execution_lookup_fn=lambda _e: None,
            load_policies_fn=boom,
            directory=str(harness.tmp_path),
        )
        monkeypatch.setenv('CITADEL_EXECUTION_ID', 'exec-1')
        monkeypatch.setenv('CITADEL_APPROVAL_POLICIES', '1')
        monkeypatch.setenv('CITADEL_GOVERNANCE_STATE_FILE', snapshot)
        monkeypatch.setenv('CITADEL_GOVERNANCE_STATE_SHA256', snapshot_sha256(snapshot))
        outbox = prepare_findings_outbox(directory=str(harness.tmp_path))
        monkeypatch.setenv('CITADEL_GOVERNANCE_FINDINGS_OUTBOX', outbox)
        parsed, _ = _run_main(_E2E_MODULE)
        assert Harness.ran(parsed) == []
        remove_findings_outbox(outbox)
        remove_governance_snapshot(snapshot)
