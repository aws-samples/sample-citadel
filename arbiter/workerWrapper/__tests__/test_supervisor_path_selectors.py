"""CIT-641 — supervisor-path approval policies match by selector and folded name.

The supervisor task path has no snapshot and no in-child policy gate.  The
parent turns the organisation's blocking policies into (a) a folded deny list
and (b) a ``DENIED_TOOL_SELECTORS`` list the child matches against every tool
call with ``selector_matches``.  These tests cover the child half and the
invariant that ties both halves to the node path:

    whenever ``evaluate_approval_policy`` blocks a call, the supervisor-path
    child refuses it too.
"""

from __future__ import annotations

import json
import os
import sys
from unittest.mock import patch

import pytest
from hypothesis import HealthCheck, example, given, settings, strategies as st

_WORKER_DIR = os.path.abspath(os.path.join(os.path.dirname(__file__), '..'))
if _WORKER_DIR not in sys.path:
    sys.path.insert(0, _WORKER_DIR)

from governance.approval_policy import (  # noqa: E402
    PolicyContext,
    evaluate_approval_policy,
    parse_policies,
    resolve_risk_class,
)
from governance.models import ArbitrationDecision  # noqa: E402
from governed_tool_handler import (  # noqa: E402
    GovernedToolHandler,
    _parse_denied_tools_env,
    record_governance_decision,
)
from supervisor_path_policy import evaluate_supervisor_path_policies  # noqa: E402
from worker_governance import build_subprocess_env  # noqa: E402

ENV_VAR = 'DENIED_TOOL_SELECTORS'
AGENT = 'agent-A'
ORG = 'org-1'


def _sel(policy_id, tool='*', agent='*', risk='*'):
    return {'policyId': policy_id, 'agentId': agent, 'toolName': tool, 'riskClass': risk}


def _decide(tool, *, selectors=None, raw=None, denied=(), agent=AGENT):
    """Run the child's deny-list decision with the selector env var set."""
    with patch.dict(os.environ), patch('governed_tool_handler.write_finding') as write:
        os.environ.pop(ENV_VAR, None)
        if raw is not None:
            os.environ[ENV_VAR] = raw
        elif selectors is not None:
            os.environ[ENV_VAR] = json.dumps(selectors)
        blocked, result = record_governance_decision(
            tool,
            'tu-1',
            agent_id=agent,
            workflow_id='wf-1',
            denied_tools=set(denied),
        )
    findings = [c.args[0] for c in write.call_args_list]
    return blocked, result, findings


# ---------------------------------------------------------------------------
# folded DENIED_TOOLS
# ---------------------------------------------------------------------------
class TestDeniedToolsAreFolded:
    @pytest.mark.parametrize(
        'denied,runtime',
        [
            ('Delete-Records', 'delete_records'),
            ('USE_AWS', 'use_aws'),
            ('delete_records', 'Delete-Records'),
            ('shell', 'SHELL'),
        ],
    )
    def test_case_and_hyphen_variants_are_denied(self, denied, runtime):
        blocked, result, findings = _decide(runtime, denied={denied})
        assert blocked is True
        assert result['status'] == 'error'
        assert findings[0].decision == ArbitrationDecision.DENY

    def test_a_different_tool_is_still_permitted(self):
        blocked, result, findings = _decide('read_file', denied={'Delete-Records'})
        assert (blocked, result) == (False, None)
        assert findings[0].decision == ArbitrationDecision.PERMIT

    def test_a_near_miss_is_still_permitted(self):
        blocked, _, _ = _decide('delete', denied={'delete_records'})
        assert blocked is False

    def test_the_deny_finding_keeps_the_runtime_spelling(self):
        _, _, findings = _decide('delete_records', denied={'Delete-Records'})
        assert findings[0].target_agent == 'tool:delete_records'

    def test_the_handler_seam_folds_too(self):
        handler = GovernedToolHandler(
            agent_id=AGENT, workflow_id='wf-1', denied_tools={'USE_AWS'}
        )
        with patch('governed_tool_handler.write_finding'):
            result = handler.preprocess({'name': 'use_aws', 'toolUseId': 'tu-9'})
        assert result is not None and result['status'] == 'error'


# ---------------------------------------------------------------------------
# DENIED_TOOL_SELECTORS in the child
# ---------------------------------------------------------------------------
class TestChildMatchesSelectors:
    def test_a_glob_refuses_a_matching_tool_and_names_the_policy(self):
        blocked, result, findings = _decide(
            'delete_records', selectors=[_sel('p-glob', 'delete_*')]
        )
        assert blocked is True
        assert 'p-glob' in result['content'][0]['text']
        assert findings[0].decision == ArbitrationDecision.DENY
        assert 'p-glob' in findings[0].reason

    def test_a_glob_lets_a_non_matching_tool_run(self):
        blocked, result, findings = _decide(
            'read_file', selectors=[_sel('p-glob', 'delete_*')]
        )
        assert (blocked, result) == (False, None)
        assert findings[0].decision == ArbitrationDecision.PERMIT

    def test_a_wildcard_refuses_every_tool(self):
        for tool in ('use_aws', 'shell', 'anything'):
            blocked, result, _ = _decide(tool, selectors=[_sel('p-all')])
            assert blocked is True
            assert 'p-all' in result['content'][0]['text']

    def test_a_risk_class_selector_refuses_a_tool_of_that_class(self):
        assert resolve_risk_class('delete_records') == 'high'
        blocked, result, _ = _decide(
            'delete_records', selectors=[_sel('p-risk', risk='high')]
        )
        assert blocked is True
        assert 'p-risk' in result['content'][0]['text']

    def test_a_risk_class_selector_lets_a_lower_class_through(self):
        assert resolve_risk_class('read_file') != 'high'
        blocked, _, _ = _decide('read_file', selectors=[_sel('p-risk', risk='high')])
        assert blocked is False

    @pytest.mark.parametrize('pattern', ['Delete-Records', 'DELETE_RECORDS', 'delete-*'])
    def test_case_and_hyphen_variants_of_a_selector_match(self, pattern):
        blocked, _, _ = _decide('delete_records', selectors=[_sel('p-var', pattern)])
        assert blocked is True

    def test_a_selector_for_another_agent_does_not_apply(self):
        blocked, _, _ = _decide(
            'shell', selectors=[_sel('p-b', 'shell', agent='agent-B')]
        )
        assert blocked is False

    def test_a_selector_for_this_agent_applies(self):
        blocked, _, _ = _decide('shell', selectors=[_sel('p-a', 'shell', agent=AGENT)])
        assert blocked is True

    def test_the_first_listed_selector_is_named(self):
        _, result, _ = _decide(
            'shell', selectors=[_sel('p-first', 'shell'), _sel('p-second')]
        )
        assert 'p-first' in result['content'][0]['text']

    def test_no_env_var_changes_nothing(self):
        blocked, result, _ = _decide('shell')
        assert (blocked, result) == (False, None)

    def test_an_empty_list_changes_nothing(self):
        blocked, _, _ = _decide('shell', selectors=[])
        assert blocked is False

    def test_the_audit_finding_is_still_written_on_refusal(self):
        _, _, findings = _decide('shell', selectors=[_sel('p-a', 'shell')])
        assert len(findings) == 1
        assert findings[0].scope_evaluated == 'worker-tool-handler'

    @pytest.mark.parametrize(
        'raw',
        [
            '{not json',
            '"a string"',
            '{"policyId": "p"}',
            '[1, 2]',
            '[{"policyId": "p"}]',
            '[{"policyId": "p", "toolName": 7, "agentId": "*", "riskClass": "*"}]',
            '[{"toolName": "x", "agentId": "*", "riskClass": "*"}]',
        ],
    )
    def test_unreadable_selectors_refuse_every_tool(self, raw):
        for tool in ('read_file', 'shell'):
            blocked, result, findings = _decide(tool, raw=raw)
            assert blocked is True
            assert result['status'] == 'error'
            assert findings[0].decision == ArbitrationDecision.DENY

    def test_the_handler_seam_reads_the_env_var(self):
        with patch.dict(os.environ, {ENV_VAR: json.dumps([_sel('p-h', 'delete_*')])}):
            handler = GovernedToolHandler(
                agent_id=AGENT, workflow_id='wf-1', denied_tools=set()
            )
        with patch('governed_tool_handler.write_finding'):
            result = handler.preprocess({'name': 'delete_all', 'toolUseId': 'tu-2'})
        assert result is not None and 'p-h' in result['content'][0]['text']


# ---------------------------------------------------------------------------
# the selectors are read once, at construction (not on every tool call)
# ---------------------------------------------------------------------------
class _FakeEvent:
    """Duck-typed BeforeToolCallEvent: ``tool_use`` and ``selected_tool``."""

    def __init__(self, name, tool_use_id='tu-1'):
        self.tool_use = {'name': name, 'toolUseId': tool_use_id}
        self.selected_tool = object()


class TestSelectorsAreReadOnceAtConstruction:
    """Tool code in the agent process can write ``os.environ``.  Clearing the
    variable after the evaluator is built must not lift a refusal."""

    def test_the_evaluator_keeps_its_selectors_after_the_env_is_cleared(self):
        from governance_tool_hook import GovernanceEvaluator

        with patch.dict(os.environ, {ENV_VAR: json.dumps([_sel('p-g', 'delete_*')])}):
            evaluator = GovernanceEvaluator(
                agent_id=AGENT, workflow_id='wf-1', denied_tools=set()
            )
        with patch.dict(os.environ), patch('governed_tool_handler.write_finding'):
            os.environ.pop(ENV_VAR, None)
            outcome = evaluator.evaluate_denylist(_FakeEvent('delete_records'))
        assert outcome.refused is True

    def test_the_evaluator_does_not_pick_up_selectors_set_after_construction(self):
        from governance_tool_hook import GovernanceEvaluator

        with patch.dict(os.environ):
            os.environ.pop(ENV_VAR, None)
            evaluator = GovernanceEvaluator(
                agent_id=AGENT, workflow_id='wf-1', denied_tools=set()
            )
        with patch.dict(os.environ, {ENV_VAR: json.dumps([_sel('p-late')])}), patch(
            'governed_tool_handler.write_finding'
        ):
            outcome = evaluator.evaluate_denylist(_FakeEvent('shell'))
        assert outcome.refused is False

    def test_the_handler_keeps_its_selectors_after_the_env_is_cleared(self):
        with patch.dict(os.environ, {ENV_VAR: json.dumps([_sel('p-h', 'delete_*')])}):
            handler = GovernedToolHandler(
                agent_id=AGENT, workflow_id='wf-1', denied_tools=set()
            )
        with patch.dict(os.environ), patch('governed_tool_handler.write_finding'):
            os.environ.pop(ENV_VAR, None)
            result = handler.preprocess({'name': 'delete_records', 'toolUseId': 'tu-3'})
        assert result is not None and 'p-h' in result['content'][0]['text']

    def test_unreadable_selectors_stay_refused_after_the_env_is_cleared(self):
        from governance_tool_hook import GovernanceEvaluator

        with patch.dict(os.environ, {ENV_VAR: '{not json'}):
            evaluator = GovernanceEvaluator(
                agent_id=AGENT, workflow_id='wf-1', denied_tools=set()
            )
        with patch.dict(os.environ), patch('governed_tool_handler.write_finding'):
            os.environ.pop(ENV_VAR, None)
            outcome = evaluator.evaluate_denylist(_FakeEvent('read_file'))
        assert outcome.refused is True

    def test_an_explicit_selector_argument_wins_over_the_env(self):
        from governance_tool_hook import GovernanceEvaluator
        from governed_tool_handler import DeniedSelectors

        with patch.dict(os.environ, {ENV_VAR: json.dumps([_sel('p-env', 'delete_*')])}):
            evaluator = GovernanceEvaluator(
                agent_id=AGENT,
                workflow_id='wf-1',
                denied_tools=set(),
                denied_selectors=DeniedSelectors(),
            )
            with patch('governed_tool_handler.write_finding'):
                outcome = evaluator.evaluate_denylist(_FakeEvent('delete_records'))
        assert outcome.refused is False


# ---------------------------------------------------------------------------
# parent -> env serialisation
# ---------------------------------------------------------------------------
class TestSelectorEnvSerialisation:
    def test_selectors_are_serialised_as_json(self):
        sels = [_sel('p1', 'delete_*'), _sel('p2', risk='high')]
        env = build_subprocess_env({}, denied_tool_selectors=sels)
        assert json.loads(env[ENV_VAR]) == sels

    def test_the_variable_is_omitted_when_empty(self):
        assert ENV_VAR not in build_subprocess_env({}, denied_tool_selectors=[])
        assert ENV_VAR not in build_subprocess_env({}, denied_tool_selectors=None)
        assert ENV_VAR not in build_subprocess_env({})


# ---------------------------------------------------------------------------
# property: the child refuses whenever the node path blocks
# ---------------------------------------------------------------------------
_TOOLS = [
    'shell', 'use_aws', 'delete_records', 'read_file', 'create_item',
    'python_repl', 'deploy_stack', 'send_message',
]


def _variants(tool):
    """Case and hyphen spellings of one runtime tool name."""
    return [
        tool,
        tool.upper(),
        tool.replace('_', '-'),
        tool.upper().replace('_', '-'),
    ]


_RUNTIME_TOOLS = st.sampled_from([v for t in _TOOLS for v in _variants(t)])
_SPELLINGS = st.sampled_from(
    [v for t in _TOOLS for v in _variants(t)]
    + ['delete_*', 'Delete-*', 'use_*', 'aws*', '*', 'send_*', 'dep*']
)
_RISKS = st.sampled_from(['*', '*', 'low', 'medium', 'high', 'critical'])
_AGENTS = st.sampled_from(['*', '*', AGENT, 'agent-B'])
_ACTIONS = st.sampled_from(['deny', 'require_approval', 'auto_approve'])
_RM_ARG_MATCH = [{'path': 'command', 'op': 'prefix', 'value': 'rm '}]
_ARG_MATCH = st.one_of(st.none(), st.just(_RM_ARG_MATCH))
_RM_ARGS = {'command': 'rm -rf /'}


def _row(
    policy_id,
    tool_name,
    *,
    action='deny',
    agent='*',
    risk='*',
    priority=500,
    enabled=True,
    org=ORG,
    arg_match=None,
):
    selector = {'agentId': agent, 'toolName': tool_name, 'riskClass': risk}
    if arg_match is not None:
        selector['argMatch'] = arg_match
    return {
        'orgId': org,
        'policyId': policy_id,
        'version': 1,
        'enabled': enabled,
        'priority': priority,
        'selector': selector,
        'action': action,
    }


@st.composite
def _scenarios(draw):
    """``(rows, runtime_tool, declared, with_args)``.

    The runtime tool is drawn first and row 0 is built to target it, so the
    node path blocks in a large share of the examples: an enabled policy of
    this organisation that denies or requires approval for this agent, whose
    tool name is a spelling variant of the tool, a trailing-glob prefix of it
    or ``*``, and whose risk class is ``*`` or the tool's own.
    """
    runtime_tool = draw(_RUNTIME_TOOLS)
    kind = draw(st.sampled_from(['variant', 'glob', 'star']))
    if kind == 'variant':
        tool_name = draw(st.sampled_from(_variants(runtime_tool)))
    elif kind == 'glob':
        cut = draw(st.integers(1, len(runtime_tool)))
        prefix = runtime_tool[:cut]
        prefix = draw(
            st.sampled_from([prefix, prefix.upper(), prefix.replace('_', '-')])
        )
        tool_name = prefix + '*'
    else:
        tool_name = '*'
    risk = draw(st.sampled_from(['*', resolve_risk_class(runtime_tool)]))
    rows = [
        _row(
            'p-target',
            tool_name,
            action=draw(st.sampled_from(['deny', 'require_approval'])),
            agent=draw(st.sampled_from(['*', AGENT])),
            risk=risk,
            priority=draw(st.integers(1, 1000)),
        )
    ]
    for i in range(draw(st.integers(0, 4))):
        rows.append(
            _row(
                f'p{i}',
                draw(_SPELLINGS),
                action=draw(_ACTIONS),
                agent=draw(_AGENTS),
                risk=draw(_RISKS),
                priority=draw(st.integers(1, 1000)),
                enabled=draw(st.booleans()),
                org=draw(st.sampled_from([ORG, ORG, 'org-2'])),
                arg_match=draw(_ARG_MATCH),
            )
        )
    declared = draw(st.lists(st.sampled_from(_TOOLS), max_size=2))
    return rows, runtime_tool, declared, draw(st.booleans())


class _State:
    enforcement_mode = 'strict'


def _parent_result(rows, declared):
    return evaluate_supervisor_path_policies(
        agent_id=AGENT,
        declared_tools=declared,
        org_id=ORG,
        workflow_id='wf-1',
        enabled=True,
        load_policies_fn=lambda org: rows,
        load_state_fn=lambda org: _State(),
        write_finding_fn=lambda f: None,
        emit_would_block_fn=lambda n: None,
    )


def _node_action(rows, runtime_tool, with_args):
    policies, _ = parse_policies(rows)
    return evaluate_approval_policy(
        policies,
        PolicyContext(
            agent_id=AGENT,
            tool_name=runtime_tool,
            risk_class=resolve_risk_class(runtime_tool),
            args=_RM_ARGS if with_args else None,
            org_id=ORG,
        ),
    ).action


def _child_blocks(rows, runtime_tool, declared):
    """The supervisor-path child's decision for one call, fed by the parent."""
    result = _parent_result(rows, declared)
    env = build_subprocess_env(
        {},
        denied_tools=sorted(result.denied_tools),
        denied_tool_selectors=list(result.selectors),
    )
    with patch.dict(os.environ), patch('governed_tool_handler.write_finding'):
        os.environ.pop('DENIED_TOOLS', None)
        os.environ.pop(ENV_VAR, None)
        os.environ.update(
            {k: v for k, v in env.items() if k in ('DENIED_TOOLS', ENV_VAR)}
        )
        blocked, _ = record_governance_decision(
            runtime_tool,
            'tu-1',
            agent_id=AGENT,
            workflow_id='wf-1',
            denied_tools=_parse_denied_tools_env(),
        )
    return blocked, env.get(ENV_VAR)


# Named cases: each is blocked by the node path, and none is covered by a
# declared tool, so only the child's selector matching can refuse it.
_NAMED_CASES = [
    pytest.param([_row('p-glob', 'delete_*')], 'delete_records', [], False, id='glob'),
    pytest.param(
        [_row('p-glob-var', 'DELETE-*', action='require_approval')],
        'delete_records', [], False, id='glob-variant-spelling',
    ),
    pytest.param([_row('p-star', '*')], 'use_aws', [], False, id='star'),
    pytest.param(
        [_row('p-risk', '*', risk='high', agent=AGENT)],
        'delete_records', [], False, id='risk-class',
    ),
    pytest.param(
        [_row('p-var', 'Delete-Records')], 'delete_records', [], False,
        id='variant-spelling-of-the-selector',
    ),
    pytest.param(
        [_row('p-var2', 'delete_records')], 'DELETE-RECORDS', [], False,
        id='variant-spelling-of-the-runtime-name',
    ),
    pytest.param(
        [_row('p-args', 'shell', arg_match=_RM_ARG_MATCH)],
        'shell', [], True, id='arg-match-selector',
    ),
]


@pytest.mark.parametrize('rows,runtime_tool,declared,with_args', _NAMED_CASES)
def test_named_cases_block_on_both_paths(rows, runtime_tool, declared, with_args):
    assert _node_action(rows, runtime_tool, with_args) in ('deny', 'require_approval')
    blocked, _ = _child_blocks(rows, runtime_tool, declared)
    assert blocked is True


@settings(
    max_examples=300,
    deadline=None,
    suppress_health_check=[HealthCheck.too_slow],
)
@given(scenario=_scenarios())
@example(scenario=([_row('p-glob', 'delete_*')], 'delete_records', [], False))
@example(
    scenario=(
        [_row('p-glob2', 'DELETE-*', action='require_approval')],
        'delete_records', [], False,
    )
)
@example(scenario=([_row('p-star', '*')], 'use_aws', [], False))
@example(
    scenario=([_row('p-risk', '*', risk='high', agent=AGENT)], 'delete_records', [], False)
)
@example(scenario=([_row('p-var', 'Delete-Records')], 'delete_records', [], False))
@example(scenario=([_row('p-var2', 'delete_records')], 'DELETE-RECORDS', [], False))
def test_child_refuses_whenever_the_node_path_blocks(scenario):
    rows, runtime_tool, declared, with_args = scenario
    node_action = _node_action(rows, runtime_tool, with_args)
    blocked, selectors_env = _child_blocks(rows, runtime_tool, declared)
    if node_action in ('deny', 'require_approval'):
        assert blocked, (node_action, rows, runtime_tool, selectors_env)


@settings(max_examples=100, deadline=None)
@given(
    tool=st.text(
        alphabet='abcdefghijklmnopqrstuvwxyzABCDEF_-0123456789', min_size=1, max_size=12
    ),
    others=st.sets(
        st.text(alphabet='abcdefghijklmnopqrstuvwxyz_-', min_size=1, max_size=12),
        max_size=4,
    ),
    listed=st.booleans(),
)
def test_with_no_selectors_a_listed_tool_is_still_refused_with_the_old_reason(
    tool, others, listed
):
    """The child never blocks less than before: with ``DENIED_TOOL_SELECTORS``
    unset, a tool on the deny list is refused and the finding keeps the
    ``tool_denied:explicit_deny_list:<tool>`` reason."""
    denied = set(others) | ({tool} if listed else set())
    blocked, result, findings = _decide(tool, denied=denied)
    if tool in denied:
        assert blocked is True
        assert result['status'] == 'error'
        assert findings[0].decision == ArbitrationDecision.DENY
        assert findings[0].reason == f'tool_denied:explicit_deny_list:{tool}'


def test_the_parent_returns_the_selector_list_for_a_glob_policy_with_no_declared_tools():
    """Anchor for the parent half: a glob ``deny`` policy yields a selector
    entry even when the agent declares no tools, and no denied tool."""
    result = _parent_result([_row('p0', 'delete_*')], [])
    assert [s['policyId'] for s in result.selectors] == ['p0']
    assert result.denied_tools == ()
