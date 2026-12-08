"""CIT-031 commit 1 — a parked tool approval resumes without re-gating the
approved call.

Defects covered (each test class is red on main):

* F2  the breaker-enabled composed path never evaluates REQUIRE_APPROVAL;
* F4  an approved call is gated again on the re-dispatch (nothing carries the
      decision into the re-run);
* F5  the turn keeps running tools after a park;
* F3  the park signal lives in a module-level list inside the agent_runner
      subprocess and never reaches the parent;
* the decision function is never wired in ``_install_tool_call_hooks``.

The decision function is injected (the commit is inert in production because
no real decision function exists yet).
"""
from __future__ import annotations

import io
import json
import os
import re
import sys
import tempfile
import textwrap
from types import SimpleNamespace
from unittest.mock import MagicMock, patch

import pytest

_WORKER_DIR = os.path.abspath(os.path.join(os.path.dirname(__file__), '..'))
if _WORKER_DIR not in sys.path:
    sys.path.insert(0, _WORKER_DIR)

from governance.models import ArbitrationDecision  # noqa: E402
from governed_tool_handler import (  # noqa: E402
    _AWAITING_APPROVAL,
    drain_awaiting_approval,
)
from governance_tool_hook import GovernanceEvaluator, tool_call_key  # noqa: E402
from tool_idempotency_hook import (  # noqa: E402
    ComposedToolHook,
    drain_governance_refusals,
)

try:
    import strands

    _HAS_STRANDS = True
except ImportError:  # pragma: no cover
    strands = None  # type: ignore[assignment]
    _HAS_STRANDS = False

needs_strands = pytest.mark.skipif(not _HAS_STRANDS, reason='strands-agents SDK not installed')

HEX64 = re.compile(r'^[0-9a-f]{64}$')


def _event(tool_name='write_db', tool_use_id='tu-1', tool_input=None):
    return SimpleNamespace(
        tool_use={
            'name': tool_name,
            'toolUseId': tool_use_id,
            'input': {'table': 't'} if tool_input is None else tool_input,
        },
        selected_tool=SimpleNamespace(tool_name=tool_name),
    )


def _require(_name):
    return ArbitrationDecision.REQUIRE_APPROVAL


def _evaluator(*, decision_fn=_require, approved=None, **over):
    kwargs = dict(
        agent_id='agent-1', workflow_id='wf-1', denied_tools=set(),
        approval_required_tools=set(),
        execution_id='exec-1', node_id='node-1',
        governance_engine_decision_fn=decision_fn,
    )
    if approved is not None:
        kwargs['approved_call_keys'] = set(approved)
    kwargs.update(over)
    return GovernanceEvaluator(**kwargs)


@pytest.fixture(autouse=True)
def _gate_on_and_clean(monkeypatch):
    monkeypatch.setenv('APPROVAL_GATE_ENABLED', 'true')
    _AWAITING_APPROVAL.clear()
    with patch('governed_tool_handler.write_finding'):
        yield
    _AWAITING_APPROVAL.clear()


# ---------------------------------------------------------------------------
# call key
# ---------------------------------------------------------------------------
class TestToolCallKey:
    def test_is_64_hex(self):
        assert HEX64.match(tool_call_key('write_db', {'a': 1}))

    def test_stable_across_key_order_and_int_float(self):
        assert tool_call_key('t', {'a': 1, 'b': 2}) == tool_call_key('t', {'b': 2.0, 'a': 1})

    def test_differs_by_tool_and_by_args(self):
        base = tool_call_key('t', {'a': 1})
        assert tool_call_key('u', {'a': 1}) != base
        assert tool_call_key('t', {'a': 2}) != base

    def test_independent_of_tool_use_id(self):
        """A re-run mints new toolUseIds; the key must not depend on one."""
        assert tool_call_key('t', {'a': 1}) == tool_call_key('t', {'a': 1})


# ---------------------------------------------------------------------------
# F4: approved call resumes without being re-gated
# ---------------------------------------------------------------------------
class TestApprovedCallResumes:
    def test_unapproved_call_parks(self):
        ev = _evaluator()
        assert ev.evaluate(_event()) is True
        signals = drain_awaiting_approval()
        assert [s['toolName'] for s in signals] == ['write_db']

    def test_signal_carries_call_key_args_hash_and_tool_use_id(self):
        _evaluator().evaluate(_event(tool_use_id='tu-9', tool_input={'table': 't'}))
        (signal,) = drain_awaiting_approval()
        assert signal['callKey'] == tool_call_key('write_db', {'table': 't'})
        assert HEX64.match(signal['argsHash'])
        assert signal['toolUseId'] == 'tu-9'

    def test_approved_call_is_not_parked_and_tool_is_untouched(self):
        key = tool_call_key('write_db', {'table': 't'})
        ev = _evaluator(approved=[key])
        event = _event()
        original = event.selected_tool
        assert ev.evaluate(event) is False
        assert event.selected_tool is original
        assert drain_awaiting_approval() == []

    def test_approval_is_keyed_by_args_not_just_tool(self):
        key = tool_call_key('write_db', {'table': 't'})
        ev = _evaluator(approved=[key])
        assert ev.evaluate(_event(tool_input={'table': 'other'})) is True
        (signal,) = drain_awaiting_approval()
        assert signal['callKey'] != key

    def test_approval_is_keyed_by_tool(self):
        key = tool_call_key('write_db', {'table': 't'})
        ev = _evaluator(approved=[key])
        assert ev.evaluate(_event(tool_name='drop_db')) is True

    def test_new_tool_use_id_on_rerun_still_matches(self):
        key = tool_call_key('write_db', {'table': 't'})
        ev = _evaluator(approved=[key])
        assert ev.evaluate(_event(tool_use_id='tu-NEW')) is False

    def test_approved_call_still_subject_to_deny_list(self):
        key = tool_call_key('write_db', {'table': 't'})
        ev = _evaluator(approved=[key], denied_tools={'write_db'})
        assert ev.evaluate(_event()) is True  # refused by the deny-list
        assert drain_awaiting_approval() == []

    def test_uncanonicalizable_input_is_refused_not_parked_or_run(self):
        ev = _evaluator()
        event = _event(tool_input={1: 'non-string key'})
        assert ev.evaluate(event) is True
        assert drain_awaiting_approval() == []
        assert event.selected_tool is not None
        assert getattr(event.selected_tool, '_error_result', None) is not None

    def test_a_then_b_two_rounds_converge_without_regating_a(self):
        """The A/B ping-pong: round 1 parks A; after approving A the re-run
        passes A and parks B; after approving B the re-run passes both."""
        ka = tool_call_key('tool_a', {'x': 1})
        kb = tool_call_key('tool_b', {'y': 2})

        # round 1: nothing approved -> A parks
        r1 = _evaluator()
        assert r1.evaluate(_event('tool_a', tool_input={'x': 1})) is True
        assert [s['callKey'] for s in drain_awaiting_approval()] == [ka]

        # round 2: A approved -> A passes, B parks (A is NOT re-gated)
        r2 = _evaluator(approved=[ka])
        assert r2.evaluate(_event('tool_a', tool_input={'x': 1})) is False
        assert r2.evaluate(_event('tool_b', tool_input={'y': 2})) is True
        # B parked: any later call is refused as parked, but only B is signalled
        assert [s['callKey'] for s in drain_awaiting_approval()] == [kb]

        # round 3: both approved -> both pass, nothing parks
        r3 = _evaluator(approved=[ka, kb])
        assert r3.evaluate(_event('tool_a', tool_input={'x': 1})) is False
        assert r3.evaluate(_event('tool_b', tool_input={'y': 2})) is False
        assert drain_awaiting_approval() == []


# ---------------------------------------------------------------------------
# F5: park latch + all gated calls reported
# ---------------------------------------------------------------------------
class TestParkLatch:
    def test_ungated_call_after_a_park_is_refused_not_executed(self):
        def fn(name):
            return (ArbitrationDecision.REQUIRE_APPROVAL if name == 'gated'
                    else ArbitrationDecision.PERMIT)

        ev = _evaluator(decision_fn=fn)
        assert ev.evaluate(_event('gated')) is True
        later = _event('harmless')
        original = later.selected_tool
        assert ev.evaluate(later) is True
        assert later.selected_tool is not original
        # the refusal is not itself a park signal
        assert [s['toolName'] for s in drain_awaiting_approval()] == ['gated']

    def test_second_gated_call_is_also_reported(self):
        ev = _evaluator()
        ev.evaluate(_event('tool_a', 'tu-1', {'x': 1}))
        ev.evaluate(_event('tool_b', 'tu-2', {'y': 2}))
        names = [s['toolName'] for s in drain_awaiting_approval()]
        assert names == ['tool_a', 'tool_b']

    def test_same_call_twice_is_reported_once(self):
        ev = _evaluator()
        ev.evaluate(_event('tool_a', 'tu-1', {'x': 1}))
        ev.evaluate(_event('tool_a', 'tu-2', {'x': 1}))
        assert len(drain_awaiting_approval()) == 1

    def test_approved_call_after_a_park_is_refused_not_executed(self):
        """Executing it now would run it before the node is re-dispatched."""
        ka = tool_call_key('tool_a', {'x': 1})
        ev = _evaluator(approved=[ka])
        assert ev.evaluate(_event('tool_b', tool_input={'y': 2})) is True  # parks B
        later = _event('tool_a', tool_input={'x': 1})
        original = later.selected_tool
        assert ev.evaluate(later) is True
        assert later.selected_tool is not original

    def test_no_latch_without_a_park(self):
        ev = _evaluator(decision_fn=lambda _n: ArbitrationDecision.PERMIT)
        assert ev.evaluate(_event('a')) is False
        assert ev.evaluate(_event('b')) is False


# ---------------------------------------------------------------------------
# F2: breaker-enabled composed path
# ---------------------------------------------------------------------------
class _Breaker:
    def __init__(self):
        self.pre_check_calls = 0

    def pre_check(self, event):
        self.pre_check_calls += 1
        return None


class TestBreakerPathEvaluatesRequireApproval:
    def test_require_approval_parks_with_breaker_enabled(self):
        breaker = _Breaker()
        composed = ComposedToolHook(governance=_evaluator(), breaker=breaker)
        event = _event()
        original = event.selected_tool
        composed._on_before_tool_call(event)
        assert event.selected_tool is not original
        assert [s['toolName'] for s in drain_awaiting_approval()] == ['write_db']

    def test_parked_call_never_reaches_the_breaker(self):
        breaker = _Breaker()
        composed = ComposedToolHook(governance=_evaluator(), breaker=breaker)
        composed._on_before_tool_call(_event())
        assert breaker.pre_check_calls == 0

    def test_deny_list_still_precedes_approval_on_breaker_path(self):
        breaker = _Breaker()
        composed = ComposedToolHook(
            governance=_evaluator(denied_tools={'write_db'}), breaker=breaker,
        )
        composed._on_before_tool_call(_event())
        assert drain_awaiting_approval() == []
        assert breaker.pre_check_calls == 0

    def test_approved_call_reaches_the_breaker_on_breaker_path(self):
        key = tool_call_key('write_db', {'table': 't'})
        breaker = _Breaker()
        composed = ComposedToolHook(governance=_evaluator(approved=[key]), breaker=breaker)
        composed._on_before_tool_call(_event())
        assert breaker.pre_check_calls == 1
        assert drain_awaiting_approval() == []

    def test_breaker_off_path_unchanged(self):
        composed = ComposedToolHook(governance=_evaluator(), breaker=None)
        composed._on_before_tool_call(_event())
        assert len(drain_awaiting_approval()) == 1


# ---------------------------------------------------------------------------
# F3: park signal crosses the subprocess boundary
# ---------------------------------------------------------------------------
def _run_main(module_source: str) -> tuple[dict, int | None]:
    import agent_runner
    with tempfile.NamedTemporaryFile(mode='w', suffix='.py', delete=False) as f:
        f.write(module_source)
        module_path = f.name
    try:
        payload = json.dumps({'modulePath': module_path, 'request': {}})
        out = io.StringIO()
        code = None
        with patch('sys.stdin') as stdin, patch('sys.stdout', out):
            stdin.read.return_value = payload
            try:
                agent_runner.main()
            except SystemExit as exc:
                code = exc.code
        return json.loads(out.getvalue()), code
    finally:
        os.unlink(module_path)


class TestSignalCrossesSubprocessBoundary:
    def test_envelope_carries_every_signal_and_exits_zero(self):
        source = textwrap.dedent('''
            from governed_tool_handler import record_awaiting_approval
            def handler(**kwargs):
                record_awaiting_approval('tool_a', 'r', 'k1', execution_id='e', node_id='n',
                                         call_key='a' * 64, args_hash='c' * 64, tool_use_id='tu-1')
                record_awaiting_approval('tool_b', 'r', 'k2', execution_id='e', node_id='n',
                                         call_key='b' * 64, args_hash='d' * 64, tool_use_id='tu-2')
                return 'turn finished'
        ''')
        parsed, code = _run_main(source)
        assert code is None  # exit 0: a park is not a failure
        assert [s['toolName'] for s in parsed['awaitingApproval']] == ['tool_a', 'tool_b']
        assert parsed['awaitingApproval'][0]['callKey'] == 'a' * 64
        assert 'usage' in parsed

    def test_no_signal_means_no_key_in_the_envelope(self):
        parsed, code = _run_main('def handler(**kw):\n    return "ok"\n')
        assert code is None
        assert parsed['response'] == 'ok'
        assert 'awaitingApproval' not in parsed

    def test_signals_from_a_previous_run_do_not_leak_into_this_turn(self):
        from governed_tool_handler import record_awaiting_approval
        record_awaiting_approval('stale', 'r', 'k', call_key='e' * 64)
        parsed, _ = _run_main('def handler(**kw):\n    return "ok"\n')
        assert 'awaitingApproval' not in parsed

    def test_refusal_takes_priority_over_a_park(self):
        source = textwrap.dedent('''
            from governance import tool_execution_ledger as ledger
            import tool_idempotency_hook as hook
            from governed_tool_handler import record_awaiting_approval
            def handler(**kwargs):
                record_awaiting_approval('tool_a', 'r', 'k1', call_key='a' * 64)
                hook._record_governance_refusal(ledger.LedgerError('boom'))
                return 'x'
        ''')
        parsed, code = _run_main(source)
        assert code not in (None, 0)
        assert 'awaitingApproval' not in parsed
        drain_governance_refusals()


_E2E_MODULE = textwrap.dedent('''
    import strands
    from strands.models.model import Model

    @strands.tool
    def tool_a(x: int) -> str:
        """a"""
        RAN.append(('tool_a', x))
        return 'a-done'

    @strands.tool
    def tool_b(y: int) -> str:
        """b"""
        RAN.append(('tool_b', y))
        return 'b-done'

    RAN = []

    class M(Model):
        def __init__(self):
            self.n = 0
        def update_config(self, **kw): pass
        def get_config(self): return {}
        async def structured_output(self, *a, **kw):
            yield {}
        async def stream(self, messages, tool_specs=None, system_prompt=None, **kwargs):
            self.n += 1
            plan = {1: ('tool_a', '{"x": 1}'), 2: ('tool_b', '{"y": 2}')}
            if self.n in plan:
                name, inp = plan[self.n]
                yield {"messageStart": {"role": "assistant"}}
                yield {"contentBlockStart": {"start": {"toolUse": {"toolUseId": f"call-{self.n}", "name": name}}}}
                yield {"contentBlockDelta": {"delta": {"toolUse": {"input": inp}}}}
                yield {"contentBlockStop": {}}
                yield {"messageStop": {"stopReason": "tool_use"}}
            else:
                yield {"messageStart": {"role": "assistant"}}
                yield {"contentBlockStart": {"start": {"text": ""}}}
                yield {"contentBlockDelta": {"delta": {"text": "done"}}}
                yield {"contentBlockStop": {}}
                yield {"messageStop": {"stopReason": "end_turn"}}
            yield {"metadata": {"usage": {"inputTokens": 1, "outputTokens": 1}}}

    def handler(**kwargs):
        agent = strands.Agent(model=M(), tools=[tool_a, tool_b], callback_handler=None)
        agent("go")
        return {'ran': RAN}
''')


@needs_strands
class TestEndToEndThroughRealStrands:
    """Real strands Agent + fake model, real hook, real ``agent_runner.main``."""

    @pytest.fixture
    def runner(self, monkeypatch):
        import agent_runner
        original_agent = strands.Agent
        monkeypatch.setenv('CITADEL_AGENT_ID', 'agent-1')
        monkeypatch.setenv('CITADEL_WORKFLOW_ID', 'wf-1')
        monkeypatch.setenv('DENIED_TOOLS', '')
        for var in ('CITADEL_EXECUTION_ID', 'CITADEL_NODE_ID', 'CITADEL_ORG_ID',
                    'CITADEL_APPROVED_TOOL_CALLS', 'APPROVAL_REQUIRED_TOOLS'):
            monkeypatch.delenv(var, raising=False)
        monkeypatch.setattr(agent_runner, '_build_constitution_gate', lambda _a: None)
        monkeypatch.setattr(agent_runner, '_build_tool_breaker', lambda *_a: None)
        monkeypatch.setattr(
            agent_runner, '_build_approval_decision_fn', lambda: _require,
        )
        try:
            yield agent_runner
        finally:
            strands.Agent = original_agent

    def test_gated_calls_park_and_are_reported_and_neither_runs(self, runner):
        parsed, code = _run_main(_E2E_MODULE)
        assert code is None
        calls = parsed['awaitingApproval']
        assert [c['toolName'] for c in calls] == ['tool_a', 'tool_b']
        assert calls[0]['callKey'] == tool_call_key('tool_a', {'x': 1})
        assert calls[1]['callKey'] == tool_call_key('tool_b', {'y': 2})
        assert json.loads(parsed['response'])['ran'] == []

    def test_rerun_with_approved_keys_executes_the_tools_and_does_not_park(
        self, runner, monkeypatch,
    ):
        keys = [tool_call_key('tool_a', {'x': 1}), tool_call_key('tool_b', {'y': 2})]
        monkeypatch.setenv('CITADEL_APPROVED_TOOL_CALLS', json.dumps(keys))
        parsed, code = _run_main(_E2E_MODULE)
        assert code is None
        assert 'awaitingApproval' not in parsed
        assert json.loads(parsed['response'])['ran'] == [['tool_a', 1], ['tool_b', 2]]

    def test_rerun_with_only_a_approved_runs_nothing_after_b_parks(
        self, runner, monkeypatch,
    ):
        monkeypatch.setenv(
            'CITADEL_APPROVED_TOOL_CALLS', json.dumps([tool_call_key('tool_a', {'x': 1})]),
        )
        parsed, _ = _run_main(_E2E_MODULE)
        assert [c['toolName'] for c in parsed['awaitingApproval']] == ['tool_b']
        # A (approved) ran before B parked; nothing ran after the park.
        assert json.loads(parsed['response'])['ran'] == [['tool_a', 1]]

    def test_malformed_approved_env_is_ignored_fail_closed(self, runner, monkeypatch):
        monkeypatch.setenv('CITADEL_APPROVED_TOOL_CALLS', '{not json')
        parsed, _ = _run_main(_E2E_MODULE)
        assert [c['toolName'] for c in parsed['awaitingApproval']][:1] == ['tool_a']


# ---------------------------------------------------------------------------
# decision-function seam in _install_tool_call_hooks
# ---------------------------------------------------------------------------
@needs_strands
class TestDecisionFunctionSeam:
    def test_install_passes_the_built_decision_fn_and_approved_keys(self, monkeypatch):
        import agent_runner
        sentinel = object()
        key = 'f' * 64
        monkeypatch.setenv('CITADEL_AGENT_ID', 'agent-1')
        monkeypatch.setenv('CITADEL_APPROVED_TOOL_CALLS', json.dumps([key, 'junk']))
        monkeypatch.delenv('CITADEL_EXECUTION_ID', raising=False)
        monkeypatch.delenv('CITADEL_NODE_ID', raising=False)
        monkeypatch.setattr(agent_runner, '_build_approval_decision_fn', lambda: sentinel)
        monkeypatch.setattr(agent_runner, '_build_constitution_gate', lambda _a: None)
        monkeypatch.setattr(agent_runner, '_build_tool_breaker', lambda *_a: None)
        original_agent = strands.Agent
        fake = MagicMock()
        try:
            with patch('governance_tool_hook.GovernanceEvaluator', fake):
                agent_runner._install_tool_call_hooks()
        finally:
            strands.Agent = original_agent
        kwargs = fake.call_args.kwargs
        assert kwargs['governance_engine_decision_fn'] is sentinel
        assert kwargs['approved_call_keys'] == {key}

    def test_default_build_returns_none_until_a_policy_exists(self):
        import agent_runner
        assert agent_runner._build_approval_decision_fn() is None


# ---------------------------------------------------------------------------
# CIT-606 (Continuum 2026-12-04): an approved call key resumes ONE call per turn
# ---------------------------------------------------------------------------
class TestApprovedCallIsSingleUseInProcess:
    def test_second_identical_call_parks_after_the_first_resumed(self):
        key = tool_call_key('write_db', {'table': 't'})
        ev = _evaluator(approved=[key])

        assert ev.evaluate(_event(tool_use_id='tu-1')) is False  # resumed
        assert ev.evaluate(_event(tool_use_id='tu-2')) is True  # parks again

        signals = drain_awaiting_approval()
        assert [s['toolUseId'] for s in signals] == ['tu-2']

    def test_a_different_argument_set_is_unaffected_by_the_consumed_key(self):
        key = tool_call_key('write_db', {'table': 't'})
        other = tool_call_key('write_db', {'table': 'u'})
        ev = _evaluator(approved=[key, other])

        assert ev.evaluate(_event(tool_use_id='tu-1')) is False
        assert ev.evaluate(_event(tool_use_id='tu-2', tool_input={'table': 'u'})) is False


# ---------------------------------------------------------------------------
# CIT-719 (Continuum 2026-12-08): the policy gate is the only place an approved
# call key is spent when a gate is configured.  Before, the gate and the
# evaluator each kept a consumed-key set over the SAME approved keys, so one
# approval ran two identical calls and the ledger said the second was held.
# ---------------------------------------------------------------------------
_GATE_ARGS = {'table': 'prod_users'}


class _FindingSink:
    def __init__(self):
        self.items = []

    def __call__(self, finding):
        self.items.append(finding)


def _policy_row(cache='call'):
    return {
        'orgId': 'org-1', 'policyId': 'p1', 'version': 1, 'enabled': True,
        'priority': 500,
        'selector': {'agentId': '*', 'toolName': 'write_db', 'riskClass': '*'},
        'action': 'require_approval', 'cache': cache,
    }


def _gated_evaluator(*, cache='call', approved=None):
    """Evaluator + policy gate handed ONE approved-key set, as agent_runner does."""
    import approval_policy_gate as gate_mod

    approved = {tool_call_key('write_db', _GATE_ARGS)} if approved is None else approved
    sink = _FindingSink()
    gate = gate_mod.ApprovalPolicyGate(
        agent_id='agent-1', workflow_id='wf-1', execution_id='exec-1',
        node_id='node-1', org_id='org-1', write_finding_fn=sink,
        load_fn=lambda: gate_mod.PolicySource(mode='strict', rows=[_policy_row(cache)]),
        approved_call_keys=approved,
    )
    ev = GovernanceEvaluator(
        agent_id='agent-1', workflow_id='wf-1', denied_tools=set(),
        approval_required_tools=set(), execution_id='exec-1', node_id='node-1',
        approved_call_keys=approved, approval_policy_gate=gate,
    )
    return ev, sink


def _gated_event(tool_use_id, tool_input=None):
    return _event(
        tool_use_id=tool_use_id,
        tool_input=dict(_GATE_ARGS) if tool_input is None else tool_input,
    )


class TestPolicyGateIsTheOnlyPlaceAnApprovedKeySpends:
    def test_one_approval_runs_exactly_one_identical_call(self):
        ev, _ = _gated_evaluator()
        refused = [ev.evaluate(_gated_event(f'tu-{i}')) for i in (1, 2, 3)]
        assert refused == [False, True, True]

    def test_only_the_calls_after_the_first_park(self):
        ev, _ = _gated_evaluator()
        for i in (1, 2, 3):
            ev.evaluate(_gated_event(f'tu-{i}'))
        assert [s['toolUseId'] for s in drain_awaiting_approval()] == ['tu-2']

    def test_second_call_does_not_run_through_the_composed_breaker_path(self):
        ev, _ = _gated_evaluator()
        hook = ComposedToolHook(
            governance=ev, idempotency=None, breaker=_Breaker(),
        )
        swapped = []
        for i in (1, 2, 3):
            event = _gated_event(f'tu-{i}')
            original = event.selected_tool
            hook._on_before_tool_call(event)
            swapped.append(event.selected_tool is not original)
        assert swapped == [False, True, True]

    def test_ledger_and_behaviour_agree_on_the_second_call(self):
        ev, sink = _gated_evaluator()
        for i in (1, 2):
            ev.evaluate(_gated_event(f'tu-{i}'))
        assert [f.reason for f in sink.items] == [
            'policy_approved:p1:write_db',
            'policy_require_approval:p1:write_db',
        ]

    def test_a_different_argument_set_parks(self):
        ev, _ = _gated_evaluator()
        assert ev.evaluate(_gated_event('tu-1', {'table': 'other'})) is True

    def test_execution_scope_approval_stays_reusable(self):
        from common.approval_requests import tool_scope_key

        ev, _ = _gated_evaluator(cache='execution', approved={tool_scope_key('write_db')})
        refused = [ev.evaluate(_gated_event(f'tu-{i}')) for i in (1, 2, 3)]
        assert refused == [False, False, False]

    def test_decision_callback_without_a_gate_still_resumes_exactly_once(self):
        key = tool_call_key('write_db', _GATE_ARGS)
        ev = _evaluator(approved=[key])
        results = [ev.evaluate(_gated_event(f'tu-{i}')) for i in (1, 2)]
        assert results == [False, True]
