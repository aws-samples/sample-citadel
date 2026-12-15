"""CIT-031 commit 2 — the worker-side approval policy gate.

One tool call in, one :class:`PolicyVerdict` out.  The policy decision comes
from the pure evaluator; ``state.enforcement_mode`` (and only that) decides
whether it is enforced, exactly as the constitution gate does; an
``eval_run_id`` records and blocks.
"""

from __future__ import annotations

import os
import pickle
import sys

import pytest

_WORKER_DIR = os.path.abspath(os.path.join(os.path.dirname(__file__), '..'))
if _WORKER_DIR not in sys.path:
    sys.path.insert(0, _WORKER_DIR)

from governance.ledger import LedgerWriteError  # noqa: E402
from governance.models import ArbitrationDecision  # noqa: E402

import approval_policy_gate as gate_mod  # noqa: E402
from constitution_gate import KNOWN_CHILD_SCOPES  # noqa: E402


def prow(
    policy_id='p1',
    *,
    action='require_approval',
    tool='*',
    agent='*',
    risk='*',
    arg_match=None,
    cache='call',
    priority=500,
    version=1,
    timeout=None,
    role=None,
):
    selector = {'agentId': agent, 'toolName': tool, 'riskClass': risk}
    if arg_match:
        selector['argMatch'] = arg_match
    out = {
        'orgId': 'org-1',
        'policyId': policy_id,
        'version': version,
        'enabled': True,
        'priority': priority,
        'selector': selector,
        'action': action,
        'cache': cache,
    }
    if timeout:
        out['timeoutSeconds'] = timeout
    if role:
        out['approverRole'] = role
    return out


class Findings:
    def __init__(self, fail=False):
        self.items = []
        self.fail = fail

    def __call__(self, finding):
        if self.fail:
            raise LedgerWriteError('ledger down')
        self.items.append(finding)


def make_gate(
    rows,
    *,
    mode='strict',
    findings=None,
    eval_run_id=None,
    error=False,
    load_raises=None,
    **over,
):
    findings = findings if findings is not None else Findings()

    def load():
        if load_raises is not None:
            raise load_raises
        return gate_mod.PolicySource(mode=mode, rows=rows, error=error)

    kwargs = dict(
        agent_id='agent-1',
        workflow_id='exec-1',
        execution_id='exec-1',
        node_id='n1',
        org_id='org-1',
        eval_run_id=eval_run_id,
        load_fn=load,
        write_finding_fn=findings,
    )
    kwargs.update(over)
    return gate_mod.ApprovalPolicyGate(**kwargs), findings


@pytest.fixture(autouse=True)
def _clean_env(monkeypatch):
    for var in (
        'ARBITER_GOVERNANCE_BYPASS',
        'CITADEL_GOVERNANCE_FINDINGS_OUTBOX',
        gate_mod.POLICIES_FLAG_ENV,
        'CITADEL_GOVERNANCE_STATE_FILE',
        'CITADEL_GOVERNANCE_STATE_SHA256',
    ):
        monkeypatch.delenv(var, raising=False)


# ---------------------------------------------------------------------------
# scope registration
# ---------------------------------------------------------------------------
def test_policy_scope_is_accepted_from_the_child():
    assert gate_mod.SCOPE_WORKER_TOOL_POLICY == 'worker-tool-policy'
    assert gate_mod.SCOPE_WORKER_TOOL_POLICY in KNOWN_CHILD_SCOPES


# ---------------------------------------------------------------------------
# no policy -> today's behaviour
# ---------------------------------------------------------------------------
class TestNoMatch:
    @pytest.mark.parametrize('rows', [[], [prow(tool='other_tool')]])
    def test_no_matching_policy_proceeds_without_a_finding(self, rows):
        gate, findings = make_gate(rows)
        v = gate.evaluate('write_db', 'tu-1', {})
        assert (v.outcome, v.action) == ('proceed', 'none')
        assert findings.items == []


# ---------------------------------------------------------------------------
# mode matrix
# ---------------------------------------------------------------------------
class TestModeMatrix:
    @pytest.mark.parametrize(
        'action,outcome',
        [
            ('deny', 'refuse'),
            ('require_approval', 'park'),
            ('auto_approve', 'proceed'),
        ],
    )
    def test_strict_enforces(self, action, outcome):
        gate, findings = make_gate([prow(action=action)], mode='strict')
        v = gate.evaluate('write_db', 'tu-1', {})
        assert v.outcome == outcome
        assert v.would_block is False
        assert len(findings.items) == 1

    @pytest.mark.parametrize('mode', ['shadow', 'permissive'])
    @pytest.mark.parametrize('action', ['deny', 'require_approval'])
    def test_non_strict_modes_log_would_block_and_proceed(self, mode, action):
        gate, findings = make_gate([prow(action=action)], mode=mode)
        v = gate.evaluate('write_db', 'tu-1', {})
        assert (v.outcome, v.would_block) == ('proceed', True)
        (finding,) = findings.items
        assert finding.reason.startswith(f'would_{action}:')

    @pytest.mark.parametrize('mode', ['shadow', 'permissive', 'strict'])
    def test_auto_approve_proceeds_in_every_mode_with_a_permit_finding(self, mode):
        gate, findings = make_gate([prow(action='auto_approve')], mode=mode)
        v = gate.evaluate('write_db', 'tu-1', {})
        assert (v.outcome, v.would_block) == ('proceed', False)
        assert findings.items[0].decision == ArbitrationDecision.PERMIT

    @pytest.mark.parametrize('mode', ['', 'unknown', 'STRICT ', None])
    def test_an_unrecognised_mode_is_enforced_like_strict(self, mode):
        gate, _ = make_gate([prow(action='deny')], mode=mode)
        assert gate.evaluate('write_db', 'tu-1', {}).outcome == 'refuse'

    def test_bypass_env_forces_the_shadow_behaviour(self, monkeypatch):
        monkeypatch.setenv('ARBITER_GOVERNANCE_BYPASS', 'true')
        gate, _ = make_gate([prow(action='deny')], mode='strict')
        v = gate.evaluate('write_db', 'tu-1', {})
        assert (v.outcome, v.would_block) == ('proceed', True)

    def test_bypass_set_after_the_gate_is_built_does_not_lift_enforcement(
        self, monkeypatch
    ):
        gate, _ = make_gate([prow(action='deny')], mode='strict')
        monkeypatch.setenv('ARBITER_GOVERNANCE_BYPASS', 'true')
        v = gate.evaluate('write_db', 'tu-1', {})
        assert (v.outcome, v.would_block) == ('refuse', False)

    def test_bypass_cleared_after_the_gate_is_built_keeps_the_bypass(
        self, monkeypatch
    ):
        monkeypatch.setenv('ARBITER_GOVERNANCE_BYPASS', 'true')
        gate, _ = make_gate([prow(action='deny')], mode='strict')
        monkeypatch.delenv('ARBITER_GOVERNANCE_BYPASS')
        v = gate.evaluate('write_db', 'tu-1', {})
        assert (v.outcome, v.would_block) == ('proceed', True)

    def test_mode_changes_enforcement_never_the_evaluation(self):
        decisions = []
        for mode in ('strict', 'shadow', 'permissive'):
            gate, findings = make_gate(
                [prow('only', action='deny', version=4)], mode=mode
            )
            v = gate.evaluate('write_db', 'tu-1', {})
            decisions.append(
                (v.decision.policy_id, v.decision.action, v.decision.policy_version)
            )
            assert len(findings.items) == 1
        assert len(set(decisions)) == 1


# ---------------------------------------------------------------------------
# eval runs: record and block
# ---------------------------------------------------------------------------
class TestEvalRun:
    @pytest.mark.parametrize('mode', ['strict', 'shadow', 'permissive'])
    @pytest.mark.parametrize('action', ['deny', 'require_approval'])
    def test_eval_run_records_and_blocks_without_parking(self, mode, action):
        gate, findings = make_gate(
            [prow(action=action)], mode=mode, eval_run_id='eval-7'
        )
        v = gate.evaluate('write_db', 'tu-1', {})
        assert v.outcome == 'refuse'
        assert v.eval_blocked is True
        (finding,) = findings.items
        assert finding.reason.startswith(f'would_{action}:')
        assert finding.eval_run_id == 'eval-7'

    def test_eval_run_auto_approve_proceeds(self):
        gate, _ = make_gate([prow(action='auto_approve')], eval_run_id='eval-7')
        assert gate.evaluate('write_db', 'tu-1', {}).outcome == 'proceed'


# ---------------------------------------------------------------------------
# a human already approved this call: resume, do not park again
# ---------------------------------------------------------------------------
class TestResume:
    ARGS = {'table': 'prod_users'}

    def keys(self, tool='write_db', args=None):
        from common.approval_requests import tool_scope_key
        from governance_tool_hook import tool_call_key

        return tool_call_key(tool, self.ARGS if args is None else args), tool_scope_key(
            tool
        )

    def test_an_approved_call_proceeds_with_a_permit_finding(self):
        call_key, _ = self.keys()
        gate, findings = make_gate(
            [prow('p1', action='require_approval')], approved_call_keys={call_key}
        )
        v = gate.evaluate('write_db', 'tu-1', self.ARGS)
        assert (v.outcome, v.resumed) == ('proceed', True)
        (finding,) = findings.items
        assert finding.decision == ArbitrationDecision.PERMIT
        assert finding.reason == 'policy_approved:p1:write_db'

    def test_a_different_argument_set_is_not_approved(self):
        call_key, _ = self.keys()
        gate, _ = make_gate([prow()], approved_call_keys={call_key})
        assert gate.evaluate('write_db', 'tu-1', {'table': 'other'}).outcome == 'park'

    def test_a_tool_key_approves_only_under_an_execution_scope_policy(self):
        _, tool_key = self.keys()
        scoped, _ = make_gate([prow(cache='execution')], approved_call_keys={tool_key})
        assert (
            scoped.evaluate('write_db', 'tu-1', {'table': 'anything'}).outcome
            == 'proceed'
        )
        per_call, _ = make_gate([prow(cache='call')], approved_call_keys={tool_key})
        assert (
            per_call.evaluate('write_db', 'tu-1', {'table': 'anything'}).outcome
            == 'park'
        )

    def test_an_approval_never_overrides_a_deny(self):
        call_key, tool_key = self.keys()
        gate, _ = make_gate(
            [prow(action='deny')], approved_call_keys={call_key, tool_key}
        )
        assert gate.evaluate('write_db', 'tu-1', self.ARGS).outcome == 'refuse'

    def test_an_approval_does_not_apply_in_an_eval_run(self):
        call_key, _ = self.keys()
        gate, _ = make_gate(
            [prow()], approved_call_keys={call_key}, eval_run_id='eval-1'
        )
        assert gate.evaluate('write_db', 'tu-1', self.ARGS).outcome == 'refuse'

    def test_a_call_that_cannot_be_keyed_is_refused_not_parked(self):
        gate, findings = make_gate([prow()])
        v = gate.evaluate('write_db', 'tu-1', {'bad': float('nan')})
        assert (v.outcome, v.unavailable) == ('refuse', True)
        assert findings.items == []


# ---------------------------------------------------------------------------
# finding contents
# ---------------------------------------------------------------------------
class TestFinding:
    def test_enforced_deny_finding_shape(self):
        gate, findings = make_gate([prow('p9', action='deny', version=3)])
        gate.evaluate('write_db', 'tu-1', {})
        (f,) = findings.items
        assert f.scope_evaluated == 'worker-tool-policy'
        assert f.decision == ArbitrationDecision.DENY
        assert f.target_agent == 'tool:write_db'
        assert f.requesting_agent == 'agent-1'
        assert f.workflow_id == 'exec-1'
        assert f.reason == 'policy_deny:p9:write_db'
        assert f.contract_evaluated == 'approval-policy:p9@v3'
        assert f.org_id == 'org-1'
        assert f.eval_run_id is None

    def test_require_approval_finding_uses_the_require_decision(self):
        gate, findings = make_gate([prow('p9', action='require_approval')])
        gate.evaluate('write_db', 'tu-1', {})
        assert findings.items[0].decision == ArbitrationDecision.REQUIRE_APPROVAL
        assert findings.items[0].reason == 'policy_require_approval:p9:write_db'

    def test_tool_arguments_never_reach_the_finding(self):
        gate, findings = make_gate([prow(action='deny')])
        gate.evaluate('write_db', 'tu-1', {'secret': 'hunter2'})
        assert 'hunter2' not in repr(findings.items[0])


# ---------------------------------------------------------------------------
# selectors the gate feeds the evaluator
# ---------------------------------------------------------------------------
class TestSelectors:
    def test_arguments_drive_arg_match(self):
        rows = [
            prow(
                'prod',
                action='deny',
                tool='write_db',
                arg_match=[{'path': 'table', 'op': 'prefix', 'value': 'prod_'}],
            )
        ]
        gate, _ = make_gate(rows)
        assert (
            gate.evaluate('write_db', 'tu-1', {'table': 'prod_users'}).outcome
            == 'refuse'
        )
        assert (
            gate.evaluate('write_db', 'tu-2', {'table': 'dev_users'}).outcome
            == 'proceed'
        )

    def test_agent_id_is_the_gates_agent(self):
        gate, _ = make_gate([prow(action='deny', agent='someone-else')])
        assert gate.evaluate('write_db', 'tu-1', {}).outcome == 'proceed'

    def test_risk_class_comes_from_the_interim_map(self):
        gate, _ = make_gate([prow('crit', action='deny', risk='critical')])
        assert gate.evaluate('shell', 'tu-1', {}).outcome == 'refuse'
        assert gate.evaluate('calculator', 'tu-2', {}).outcome == 'proceed'
        assert gate.evaluate('totally_unknown_tool', 'tu-3', {}).outcome == 'proceed'

    def test_decision_exposes_cache_timeout_and_role_for_the_park_record(self):
        gate, _ = make_gate(
            [prow(cache='execution', timeout=900, role='admin', version=2)]
        )
        v = gate.evaluate('shell', 'tu-1', {})
        assert (
            v.decision.cache,
            v.decision.timeout_seconds,
            v.decision.approver_role,
        ) == ('execution', 900, 'admin')
        assert v.decision.risk_class == 'critical'


# ---------------------------------------------------------------------------
# fail-closed paths
# ---------------------------------------------------------------------------
class TestFailClosed:
    @pytest.mark.parametrize('mode', ['strict', 'shadow', 'permissive'])
    @pytest.mark.parametrize('action', ['deny', 'require_approval', 'auto_approve'])
    def test_an_unwritable_finding_refuses_in_every_mode(self, mode, action):
        gate, _ = make_gate(
            [prow(action=action)], mode=mode, findings=Findings(fail=True)
        )
        v = gate.evaluate('write_db', 'tu-1', {})
        assert (v.outcome, v.audit_write_failed) == ('refuse', True)

    def test_an_unwritable_finding_is_recorded_for_node_failure(self, monkeypatch):
        recorded = []
        monkeypatch.setattr(gate_mod, '_record_write_refusal', recorded.append)
        gate, _ = make_gate([prow()], findings=Findings(fail=True))
        gate.evaluate('write_db', 'tu-1', {})
        assert len(recorded) == 1

    @pytest.mark.parametrize('mode', ['strict', 'shadow'])
    def test_state_that_cannot_be_loaded_refuses_in_every_mode(self, mode):
        gate, findings = make_gate(
            [prow()], mode=mode, load_raises=RuntimeError('boom')
        )
        v = gate.evaluate('write_db', 'tu-1', {})
        assert (v.outcome, v.unavailable) == ('refuse', True)
        assert findings.items == []

    def test_unreadable_policies_refuse_under_strict(self):
        gate, _ = make_gate(None, mode='strict', error=True)
        v = gate.evaluate('write_db', 'tu-1', {})
        assert (v.outcome, v.unavailable) == ('refuse', True)

    def test_unreadable_policies_proceed_under_shadow_with_a_warning(self, caplog):
        gate, _ = make_gate(None, mode='shadow', error=True)
        with caplog.at_level('WARNING'):
            v = gate.evaluate('write_db', 'tu-1', {})
        assert v.outcome == 'proceed'
        assert 'unavailable' in caplog.text

    def test_a_snapshot_without_the_policy_key_is_unreadable_not_skipped(self):
        gate, _ = make_gate(None, mode='strict', error=False)
        assert gate.evaluate('write_db', 'tu-1', {}).outcome == 'refuse'

    def test_an_evaluator_crash_refuses(self, monkeypatch):
        def boom(*_a, **_k):
            raise RuntimeError('evaluator bug')

        monkeypatch.setattr(gate_mod, 'evaluate_approval_policy', boom)
        gate, _ = make_gate([prow()], mode='shadow')
        v = gate.evaluate('write_db', 'tu-1', {})
        assert (v.outcome, v.unavailable) == ('refuse', True)

    def test_malformed_rows_are_dropped_not_matched(self):
        rows = [
            {'policyId': 'junk', 'action': 'auto_approve'},
            prow('good', action='deny'),
        ]
        gate, _ = make_gate(rows)
        assert gate.evaluate('write_db', 'tu-1', {}).decision.policy_id == 'good'


# ---------------------------------------------------------------------------
# findings outbox delivery (the subprocess has no ledger credentials)
# ---------------------------------------------------------------------------
class TestOutbox:
    def test_findings_go_to_the_outbox_when_one_is_configured(
        self, tmp_path, monkeypatch
    ):
        outbox = tmp_path / 'outbox.jsonl'
        outbox.write_text('')
        monkeypatch.setenv('CITADEL_GOVERNANCE_FINDINGS_OUTBOX', str(outbox))
        direct = Findings()
        gate, _ = make_gate([prow(action='deny')], findings=direct)
        gate.evaluate('write_db', 'tu-1', {})
        assert direct.items == []
        assert 'worker-tool-policy' in outbox.read_text()


# ---------------------------------------------------------------------------
# build from the subprocess env
# ---------------------------------------------------------------------------
class TestBuildFromEnv:
    def test_flag_unset_skips_the_phase(self):
        assert gate_mod.build_approval_policy_gate_from_env('agent-1') is None

    def test_flag_set_without_a_snapshot_builds_a_gate_that_refuses(self, monkeypatch):
        monkeypatch.setenv(gate_mod.POLICIES_FLAG_ENV, '1')
        monkeypatch.setenv('CITADEL_EXECUTION_ID', 'exec-1')
        gate = gate_mod.build_approval_policy_gate_from_env('agent-1')
        assert gate is not None
        assert gate.evaluate('write_db', 'tu-1', {}).outcome == 'refuse'

    def test_snapshot_policies_and_mode_are_read_from_the_parents_file(
        self, tmp_path, monkeypatch
    ):
        import hashlib
        from types import SimpleNamespace

        payload = pickle.dumps(
            {
                'state': SimpleNamespace(enforcement_mode='shadow'),
                'execution': None,
                'approval_policies': [prow('snap', action='deny')],
            }
        )
        path = tmp_path / 'snap.pkl'
        path.write_bytes(payload)
        monkeypatch.setenv(gate_mod.POLICIES_FLAG_ENV, '1')
        monkeypatch.setenv('CITADEL_EXECUTION_ID', 'exec-1')
        monkeypatch.setenv('CITADEL_ORG_ID', 'org-1')
        monkeypatch.setenv('CITADEL_GOVERNANCE_STATE_FILE', str(path))
        monkeypatch.setenv(
            'CITADEL_GOVERNANCE_STATE_SHA256', hashlib.sha256(payload).hexdigest()
        )
        gate = gate_mod.build_approval_policy_gate_from_env('agent-1')
        gate._write_finding_fn = Findings()
        v = gate.evaluate('write_db', 'tu-1', {})
        assert v.decision.policy_id == 'snap'
        assert (v.outcome, v.would_block) == ('proceed', True)  # shadow

    def test_a_snapshot_that_fails_its_digest_refuses(self, tmp_path, monkeypatch):
        path = tmp_path / 'snap.pkl'
        path.write_bytes(pickle.dumps({'state': object(), 'approval_policies': []}))
        monkeypatch.setenv(gate_mod.POLICIES_FLAG_ENV, '1')
        monkeypatch.setenv('CITADEL_EXECUTION_ID', 'exec-1')
        monkeypatch.setenv('CITADEL_GOVERNANCE_STATE_FILE', str(path))
        monkeypatch.setenv('CITADEL_GOVERNANCE_STATE_SHA256', '0' * 64)
        gate = gate_mod.build_approval_policy_gate_from_env('agent-1')
        assert gate.evaluate('write_db', 'tu-1', {}).outcome == 'refuse'


# ---------------------------------------------------------------------------
# CIT-606 (Continuum 2026-12-04): a node-scope approval resumes ONE call per turn
# ---------------------------------------------------------------------------
class TestApprovalIsSingleUse:
    ARGS = {'table': 'prod_users'}

    def test_second_identical_call_parks_after_the_first_resumed(self):
        from governance_tool_hook import tool_call_key

        call_key = tool_call_key('write_db', self.ARGS)
        gate, _ = make_gate([prow()], approved_call_keys={call_key})

        assert gate.evaluate('write_db', 'tu-1', self.ARGS).outcome == 'proceed'
        assert gate.evaluate('write_db', 'tu-2', self.ARGS).outcome == 'park'

    def test_an_execution_scope_tool_key_stays_reusable(self):
        from common.approval_requests import tool_scope_key

        gate, _ = make_gate(
            [prow(cache='execution')], approved_call_keys={tool_scope_key('write_db')}
        )

        for tool_use_id in ('tu-1', 'tu-2', 'tu-3'):
            assert gate.evaluate('write_db', tool_use_id, self.ARGS).outcome == 'proceed'
