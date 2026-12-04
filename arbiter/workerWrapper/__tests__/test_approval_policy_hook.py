"""CIT-031 commit 2 — the approval policy gate on the worker tool-call seam.

Drives ``GovernanceEvaluator`` / ``ComposedToolHook`` with a real
``ApprovalPolicyGate`` (injected state, no AWS) and checks where in the
sequence the policy phase sits and what each outcome does to the call.
"""

from __future__ import annotations

import os
import sys
from types import SimpleNamespace
from unittest.mock import MagicMock, patch

import pytest

_WORKER_DIR = os.path.abspath(os.path.join(os.path.dirname(__file__), '..'))
if _WORKER_DIR not in sys.path:
    sys.path.insert(0, _WORKER_DIR)

from governance.ledger import LedgerWriteError  # noqa: E402
from governed_tool_handler import (  # noqa: E402
    _AWAITING_APPROVAL,
    drain_awaiting_approval,
    has_awaiting_approval,
)
from governance_tool_hook import GovernanceEvaluator, tool_call_key  # noqa: E402
from tool_idempotency_hook import ComposedToolHook  # noqa: E402

import approval_policy_gate as gate_mod  # noqa: E402


def prow(
    policy_id='p1',
    *,
    action='require_approval',
    tool='write_db',
    cache='call',
    timeout=None,
    role=None,
    risk='*',
):
    out = {
        'orgId': 'org-1',
        'policyId': policy_id,
        'version': 4,
        'enabled': True,
        'priority': 500,
        'selector': {'agentId': '*', 'toolName': tool, 'riskClass': risk},
        'action': action,
        'cache': cache,
    }
    if timeout:
        out['timeoutSeconds'] = timeout
    if role:
        out['approverRole'] = role
    return out


class Sink:
    def __init__(self, fail=False):
        self.items, self.fail = [], fail

    def __call__(self, finding):
        if self.fail:
            raise LedgerWriteError('down')
        self.items.append(finding)


def make_gate(rows, *, mode='strict', sink=None, eval_run_id=None, approved=None):
    sink = sink or Sink()
    gate = gate_mod.ApprovalPolicyGate(
        agent_id='agent-1',
        workflow_id='wf-1',
        execution_id='exec-1',
        node_id='node-1',
        org_id='org-1',
        eval_run_id=eval_run_id,
        write_finding_fn=sink,
        load_fn=lambda: gate_mod.PolicySource(mode=mode, rows=rows),
        approved_call_keys=approved,
    )
    return gate, sink


def _event(tool_name='write_db', tool_use_id='tu-1', tool_input=None):
    return SimpleNamespace(
        tool_use={
            'name': tool_name,
            'toolUseId': tool_use_id,
            'input': {'table': 't'} if tool_input is None else tool_input,
        },
        selected_tool=SimpleNamespace(tool_name=tool_name),
    )


def _evaluator(gate, **over):
    kwargs = dict(
        agent_id='agent-1',
        workflow_id='wf-1',
        denied_tools=set(),
        approval_required_tools=set(),
        execution_id='exec-1',
        node_id='node-1',
        approval_policy_gate=gate,
    )
    kwargs.update(over)
    return GovernanceEvaluator(**kwargs)


def _text(event):
    return event.selected_tool._error_result['content'][0]['text']


@pytest.fixture(autouse=True)
def _gate_on_and_clean(monkeypatch):
    monkeypatch.setenv('APPROVAL_GATE_ENABLED', 'true')
    monkeypatch.delenv('ARBITER_GOVERNANCE_BYPASS', raising=False)
    _AWAITING_APPROVAL.clear()
    with patch('governed_tool_handler.write_finding'):
        yield
    _AWAITING_APPROVAL.clear()


# ---------------------------------------------------------------------------
# outcomes at the evaluator
# ---------------------------------------------------------------------------
class TestOutcomes:
    def test_no_matching_policy_leaves_the_call_untouched(self):
        gate, sink = make_gate([prow(tool='other')])
        ev = _event()
        original = ev.selected_tool
        assert _evaluator(gate).evaluate(ev) is False
        assert ev.selected_tool is original
        assert drain_awaiting_approval() == []
        assert sink.items == []

    def test_auto_approve_leaves_the_call_untouched(self):
        gate, _ = make_gate([prow(action='auto_approve')])
        ev = _event()
        original = ev.selected_tool
        assert _evaluator(gate).evaluate(ev) is False
        assert ev.selected_tool is original

    def test_deny_refuses_without_parking(self):
        gate, _ = make_gate([prow(action='deny')])
        ev = _event()
        assert _evaluator(gate).evaluate(ev) is True
        assert drain_awaiting_approval() == []
        assert 'approval policy' in _text(ev)
        assert 'p1' in _text(ev)

    def test_require_approval_parks_with_the_policy_metadata(self):
        gate, _ = make_gate(
            [prow(tool='shell', cache='execution', timeout=900, role='admin')]
        )
        ev = _event(tool_name='shell', tool_input={'cmd': 'ls'})
        assert _evaluator(gate).evaluate(ev) is True
        (signal,) = drain_awaiting_approval()
        assert signal['toolName'] == 'shell'
        assert signal['callKey'] == tool_call_key('shell', {'cmd': 'ls'})
        assert signal['policyId'] == 'p1'
        assert signal['policyVersion'] == 4
        assert signal['cacheScope'] == 'execution'
        assert signal['timeoutSeconds'] == 900
        assert signal['approverRole'] == 'admin'
        assert signal['riskClass'] == 'critical'

    def test_require_approval_with_the_gate_flag_off_acts_as_deny(self, monkeypatch):
        monkeypatch.setenv('APPROVAL_GATE_ENABLED', 'false')
        gate, _ = make_gate([prow()])
        ev = _event()
        assert _evaluator(gate).evaluate(ev) is True
        assert drain_awaiting_approval() == []
        assert 'not authorised' in _text(ev)

    def test_an_approved_call_runs_and_is_not_parked(self):
        key = tool_call_key('write_db', {'table': 't'})
        gate, sink = make_gate([prow()], approved={key})
        ev = _event()
        original = ev.selected_tool
        assert _evaluator(gate, approved_call_keys={key}).evaluate(ev) is False
        assert ev.selected_tool is original
        assert drain_awaiting_approval() == []
        assert sink.items[0].reason == 'policy_approved:p1:write_db'

    @pytest.mark.parametrize('mode', ['shadow', 'permissive'])
    @pytest.mark.parametrize('action', ['deny', 'require_approval'])
    def test_non_strict_modes_let_the_call_run(self, mode, action):
        gate, sink = make_gate([prow(action=action)], mode=mode)
        ev = _event()
        original = ev.selected_tool
        assert _evaluator(gate).evaluate(ev) is False
        assert ev.selected_tool is original
        assert drain_awaiting_approval() == []
        assert sink.items[0].reason.startswith(f'would_{action}')

    @pytest.mark.parametrize('action', ['deny', 'require_approval'])
    def test_eval_run_records_and_blocks_without_parking(self, action):
        gate, sink = make_gate([prow(action=action)], eval_run_id='eval-1')
        ev = _event()
        assert _evaluator(gate, eval_run_id='eval-1').evaluate(ev) is True
        assert drain_awaiting_approval() == []
        assert sink.items[0].eval_run_id == 'eval-1'
        assert 'eval' in _text(ev).lower()

    def test_an_unwritable_finding_refuses_with_the_audit_message(self):
        gate, _ = make_gate([prow(action='auto_approve')], sink=Sink(fail=True))
        ev = _event()
        assert _evaluator(gate).evaluate(ev) is True
        assert 'audit record could not be written' in _text(ev)

    def test_an_unavailable_policy_set_refuses_with_a_distinct_message(self):
        gate = gate_mod.ApprovalPolicyGate(
            agent_id='a',
            workflow_id='w',
            execution_id='e',
            node_id='n',
            org_id='org-1',
            load_fn=lambda: gate_mod.PolicySource(mode='strict', rows=None),
        )
        ev = _event()
        assert _evaluator(gate).evaluate(ev) is True
        assert 'could not be read' in _text(ev)
        assert drain_awaiting_approval() == []


class TestParkLatch:
    def test_after_a_park_a_later_call_that_would_proceed_is_refused(self):
        gate, _ = make_gate([prow(tool='write_db')])
        ev_a = _event('write_db', 'tu-1')
        assert _evaluator(gate).evaluate(ev_a) is True
        later = _event('read_db', 'tu-2')
        assert _evaluator(gate).evaluate(later) is True
        assert 'parked' in _text(later)

    def test_a_second_gated_call_is_reported_with_the_first(self):
        gate, _ = make_gate([prow(tool='*')])
        _evaluator(gate).evaluate(_event('a', 'tu-1', {'x': 1}))
        _evaluator(gate).evaluate(_event('b', 'tu-2', {'x': 2}))
        assert [s['toolName'] for s in drain_awaiting_approval()] == ['a', 'b']

    def test_a_refusal_does_not_set_the_latch(self):
        gate, _ = make_gate([prow(action='deny')])
        _evaluator(gate).evaluate(_event())
        assert has_awaiting_approval() is False


# ---------------------------------------------------------------------------
# ordering on the composed seam
# ---------------------------------------------------------------------------
def _composed(gate, *, breaker=None, idempotency=None, **gov_over):
    governance = _evaluator(gate, **gov_over)
    return ComposedToolHook(
        governance=governance, idempotency=idempotency, breaker=breaker
    )


class TestComposedOrdering:
    def test_a_parked_call_never_reaches_the_breaker_or_the_reserve(self):
        gate, _ = make_gate([prow()])
        breaker = MagicMock()
        idem = MagicMock()
        ev = _event()
        _composed(gate, breaker=breaker, idempotency=idem)._on_before_tool_call(ev)
        breaker.pre_check.assert_not_called()
        idem._on_before_tool_call.assert_not_called()
        assert len(drain_awaiting_approval()) == 1

    def test_a_denied_call_never_reaches_the_breaker_or_the_reserve(self):
        gate, _ = make_gate([prow(action='deny')])
        breaker = MagicMock()
        idem = MagicMock()
        _composed(gate, breaker=breaker, idempotency=idem)._on_before_tool_call(
            _event()
        )
        breaker.pre_check.assert_not_called()
        idem._on_before_tool_call.assert_not_called()

    def test_the_deny_list_beats_the_policy(self):
        gate, sink = make_gate([prow(action='auto_approve')])
        ev = _event()
        _composed(gate, denied_tools={'write_db'})._on_before_tool_call(ev)
        assert 'not authorised' in _text(ev)
        assert sink.items == []  # the policy phase never ran

    def test_auto_approve_does_not_bypass_the_breaker_or_the_legacy_gate(self):
        gate, _ = make_gate([prow(action='auto_approve')])
        breaker = MagicMock()
        breaker.pre_check.return_value = None
        ev = _event()
        _composed(
            gate, breaker=breaker, approval_required_tools={'write_db'}
        )._on_before_tool_call(ev)
        breaker.pre_check.assert_called_once()
        assert 'pre-granted approval' in _text(ev) or 'approval' in _text(ev).lower()

    def test_breaker_off_and_on_paths_park_the_same_call(self):
        for breaker in (None, MagicMock()):
            _AWAITING_APPROVAL.clear()
            gate, _ = make_gate([prow()])
            _composed(gate, breaker=breaker)._on_before_tool_call(_event())
            assert [s['toolName'] for s in drain_awaiting_approval()] == ['write_db']

    def test_a_call_with_no_policy_flows_on_to_the_breaker(self):
        gate, _ = make_gate([prow(tool='other')])
        breaker = MagicMock()
        breaker.pre_check.return_value = None
        _composed(gate, breaker=breaker)._on_before_tool_call(_event())
        breaker.pre_check.assert_called_once()
