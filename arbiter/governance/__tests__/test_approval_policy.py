"""Approval policy evaluator (CIT-031): pure, deterministic, never raises.

Covers the policy row parser, the selector matcher (agent, tool glob, risk
class, argMatch), most-specific-wins ordering, tie-breaking (priority, then
deny > require_approval > auto_approve) and the interim tool risk-class map.
"""

from __future__ import annotations

import itertools
import os
import sys
from decimal import Decimal

import pytest
from hypothesis import HealthCheck, given, settings
from hypothesis import strategies as st

_PROJECT_ROOT = os.path.abspath(
    os.path.join(os.path.dirname(__file__), '..', '..', '..')
)
if _PROJECT_ROOT not in sys.path:
    sys.path.insert(0, _PROJECT_ROOT)

from arbiter.governance import approval_policy as ap  # noqa: E402

ORG = 'org-1'


def row(
    policy_id='p1',
    *,
    action='require_approval',
    agent='*',
    tool='*',
    risk='*',
    arg_match=None,
    priority=500,
    enabled=True,
    cache=None,
    timeout=None,
    approver_role=None,
    version=1,
    org=ORG,
):
    selector = {'agentId': agent, 'toolName': tool, 'riskClass': risk}
    if arg_match is not None:
        selector['argMatch'] = arg_match
    out = {
        'orgId': org,
        'policyId': policy_id,
        'version': version,
        'enabled': enabled,
        'priority': priority,
        'selector': selector,
        'action': action,
    }
    if cache is not None:
        out['cache'] = cache
    if timeout is not None:
        out['timeoutSeconds'] = timeout
    if approver_role is not None:
        out['approverRole'] = approver_role
    return out


def policies(*rows):
    parsed, rejected = ap.parse_policies(list(rows))
    assert rejected == 0, rows
    return parsed


def ctx(tool='aws_s3_put', agent='agent-1', risk=None, args=None, org=ORG):
    return ap.PolicyContext(
        agent_id=agent, tool_name=tool, risk_class=risk, args=args or {}, org_id=org
    )


# ---------------------------------------------------------------------------
# parse_policy
# ---------------------------------------------------------------------------
class TestParse:
    def test_valid_row_gets_defaults(self):
        p = ap.parse_policy(row())
        assert p.cache == 'call'
        assert p.approver_role == 'architect'
        assert p.timeout_seconds is None
        assert p.enabled is True
        assert p.selector.arg_match == ()

    def test_dynamodb_decimals_are_accepted(self):
        p = ap.parse_policy(
            row(priority=Decimal('10'), version=Decimal('3'), timeout=Decimal('120'))
        )
        assert (p.priority, p.version, p.timeout_seconds) == (10, 3, 120)

    @pytest.mark.parametrize(
        'bad',
        [
            row(action='allow'),
            row(action=''),
            row(action=None),
            row(agent=''),
            row(tool=''),
            row(tool='a*b'),
            row(tool='*abc'),
            row(tool='a b'),
            row(risk='severe'),
            row(cache='forever'),
            row(approver_role='developer'),
            row(priority=-1),
            row(priority=1001),
            row(priority=True),
            row(priority='5'),
            row(timeout=59),
            row(timeout=604801),
            row(timeout=True),
            row(policy_id=''),
            row(policy_id=None),
            row(version=0),
            row(version=True),
            row(arg_match=[{'path': 'a.b.c.d', 'op': 'eq', 'value': 1}]),
            row(arg_match=[{'path': 'a', 'op': 'regex', 'value': '.*'}]),
            row(arg_match=[{'path': '', 'op': 'eq', 'value': 1}]),
            row(arg_match=[{'path': 'a', 'op': 'in', 'value': 'not-a-list'}]),
            row(arg_match=[{'path': 'a', 'op': 'prefix', 'value': 5}]),
            row(arg_match='nope'),
            {'orgId': ORG, 'policyId': 'p'},
            'not a dict',
            None,
            42,
            [],
        ],
    )
    def test_malformed_rows_are_rejected_without_raising(self, bad):
        assert ap.parse_policy(bad) is None

    def test_parse_policies_counts_rejected_rows(self):
        parsed, rejected = ap.parse_policies([row('a'), row('b', action='x'), None])
        assert [p.policy_id for p in parsed] == ['a']
        assert rejected == 2

    def test_parse_policies_tolerates_a_non_list(self):
        assert ap.parse_policies(None) == ([], 0)

    def test_round_trip_through_to_dict(self):
        original = ap.parse_policy(
            row(
                tool='aws_s3_*',
                risk='high',
                agent='a1',
                cache='execution',
                timeout=300,
                approver_role='admin',
                arg_match=[{'path': 'bucket', 'op': 'prefix', 'value': 'prod-'}],
            )
        )
        assert ap.parse_policy(ap.policy_to_dict(original)) == original


# ---------------------------------------------------------------------------
# selector matching
# ---------------------------------------------------------------------------
class TestMatching:
    def test_all_wildcard_row_matches_everything(self):
        d = ap.evaluate_approval_policy(policies(row()), ctx())
        assert d.action == 'require_approval' and d.policy_id == 'p1'

    def test_no_policies_means_no_decision(self):
        assert ap.evaluate_approval_policy([], ctx()).action == 'none'

    def test_exact_tool_matches_only_that_tool(self):
        ps = policies(row(tool='aws_s3_put'))
        assert (
            ap.evaluate_approval_policy(ps, ctx(tool='aws_s3_put')).action
            == 'require_approval'
        )
        assert ap.evaluate_approval_policy(ps, ctx(tool='aws_s3_put2')).action == 'none'
        assert ap.evaluate_approval_policy(ps, ctx(tool='aws_s3_pu')).action == 'none'

    def test_trailing_glob_matches_prefix_including_the_bare_prefix(self):
        ps = policies(row(tool='aws_s3_*'))
        assert (
            ap.evaluate_approval_policy(ps, ctx(tool='aws_s3_put')).action
            == 'require_approval'
        )
        assert (
            ap.evaluate_approval_policy(ps, ctx(tool='aws_s3_')).action
            == 'require_approval'
        )
        assert ap.evaluate_approval_policy(ps, ctx(tool='aws_s2_put')).action == 'none'
        assert ap.evaluate_approval_policy(ps, ctx(tool='xaws_s3_put')).action == 'none'

    def test_tool_names_compare_case_and_hyphen_insensitively(self):
        ps = policies(row(tool='aws_s3_put', action='deny'))
        assert ap.evaluate_approval_policy(ps, ctx(tool='AWS-S3-Put')).action == 'deny'

    def test_agent_selector_is_exact(self):
        ps = policies(row(agent='agent-1'))
        assert (
            ap.evaluate_approval_policy(ps, ctx(agent='agent-1')).action
            == 'require_approval'
        )
        assert ap.evaluate_approval_policy(ps, ctx(agent='agent-10')).action == 'none'
        assert ap.evaluate_approval_policy(ps, ctx(agent='Agent-1')).action == 'none'

    def test_risk_class_selector_needs_a_known_class(self):
        ps = policies(row(risk='high'))
        assert (
            ap.evaluate_approval_policy(ps, ctx(risk='high')).action
            == 'require_approval'
        )
        assert ap.evaluate_approval_policy(ps, ctx(risk='low')).action == 'none'
        assert ap.evaluate_approval_policy(ps, ctx(risk=None)).action == 'none'

    def test_unknown_risk_class_still_matches_a_wildcard_row(self):
        ps = policies(row(risk='*'))
        assert (
            ap.evaluate_approval_policy(ps, ctx(risk=None)).action == 'require_approval'
        )

    def test_disabled_rows_are_ignored(self):
        ps = policies(row(enabled=False, action='deny'))
        assert ap.evaluate_approval_policy(ps, ctx()).action == 'none'

    def test_a_row_for_another_org_is_ignored(self):
        ps = policies(row(org='other-org', action='deny'))
        assert ap.evaluate_approval_policy(ps, ctx(org=ORG)).action == 'none'

    def test_decision_carries_the_policy_metadata(self):
        ps = policies(
            row(
                action='require_approval',
                cache='execution',
                timeout=900,
                approver_role='admin',
                version=7,
            )
        )
        d = ap.evaluate_approval_policy(ps, ctx(risk='high'))
        assert (
            d.policy_version,
            d.cache,
            d.timeout_seconds,
            d.approver_role,
            d.risk_class,
        ) == (7, 'execution', 900, 'admin', 'high')


class TestArgMatch:
    def sel(self, op, value, path='bucket'):
        return [{'path': path, 'op': op, 'value': value}]

    def run(self, arg_match, args):
        ps = policies(row(arg_match=arg_match))
        return ap.evaluate_approval_policy(ps, ctx(args=args)).action

    def test_eq_matches_equal_scalar_only(self):
        assert (
            self.run(self.sel('eq', 'prod'), {'bucket': 'prod'}) == 'require_approval'
        )
        assert self.run(self.sel('eq', 'prod'), {'bucket': 'prod2'}) == 'none'

    def test_eq_does_not_conflate_bool_and_int(self):
        assert self.run(self.sel('eq', 1), {'bucket': True}) == 'none'
        assert self.run(self.sel('eq', True), {'bucket': 1}) == 'none'
        assert self.run(self.sel('eq', True), {'bucket': True}) == 'require_approval'

    def test_in_matches_any_member(self):
        assert (
            self.run(self.sel('in', ['a', 'b']), {'bucket': 'b'}) == 'require_approval'
        )
        assert self.run(self.sel('in', ['a', 'b']), {'bucket': 'c'}) == 'none'

    def test_prefix_matches_string_prefix_only(self):
        assert (
            self.run(self.sel('prefix', 'prod-'), {'bucket': 'prod-1'})
            == 'require_approval'
        )
        assert self.run(self.sel('prefix', 'prod-'), {'bucket': 'xprod-1'}) == 'none'
        assert self.run(self.sel('prefix', 'prod-'), {'bucket': 5}) == 'none'

    def test_exists_true_and_false(self):
        assert self.run(self.sel('exists', True), {'bucket': 'x'}) == 'require_approval'
        assert self.run(self.sel('exists', True), {}) == 'none'
        assert self.run(self.sel('exists', False), {}) == 'require_approval'
        assert self.run(self.sel('exists', False), {'bucket': 'x'}) == 'none'

    def test_nested_dotted_path(self):
        am = self.sel('eq', 'x', path='a.b')
        assert self.run(am, {'a': {'b': 'x'}}) == 'require_approval'
        assert self.run(am, {'a': {'b': 'y'}}) == 'none'
        assert self.run(am, {'a': 'x'}) == 'none'

    def test_every_entry_must_match(self):
        am = [
            {'path': 'a', 'op': 'eq', 'value': 1},
            {'path': 'b', 'op': 'eq', 'value': 2},
        ]
        assert self.run(am, {'a': 1, 'b': 2}) == 'require_approval'
        assert self.run(am, {'a': 1, 'b': 3}) == 'none'

    @pytest.mark.parametrize('args', [None, 'text', 5, ['a'], {'bucket': {'x': 1}}])
    def test_non_dict_or_odd_args_never_raise(self, args):
        assert self.run(self.sel('eq', 'x'), args) == 'none'


# ---------------------------------------------------------------------------
# ordering
# ---------------------------------------------------------------------------
class TestSpecificityOrdering:
    """exact agent + exact tool > exact tool > glob tool > risk class > all-wildcard."""

    LADDER = [
        row('agent-tool', agent='agent-1', tool='aws_s3_put', action='auto_approve'),
        row('exact-tool', tool='aws_s3_put', action='deny'),
        row('glob-tool', tool='aws_s3_*', action='require_approval'),
        row('risk', risk='high', action='auto_approve'),
        row('default', action='deny'),
    ]

    def test_each_rung_beats_every_rung_below_it(self):
        for start in range(len(self.LADDER)):
            subset = self.LADDER[start:]
            d = ap.evaluate_approval_policy(
                policies(*subset),
                ctx(agent='agent-1', tool='aws_s3_put', risk='high'),
            )
            assert d.policy_id == subset[0]['policyId']

    def test_a_longer_glob_beats_a_shorter_glob(self):
        ps = policies(
            row('short', tool='aws_*'), row('long', tool='aws_s3_*', action='deny')
        )
        assert (
            ap.evaluate_approval_policy(ps, ctx(tool='aws_s3_put')).policy_id == 'long'
        )

    def test_more_arg_matches_beat_fewer_at_equal_selector(self):
        one = row(
            'one',
            tool='t',
            arg_match=[{'path': 'a', 'op': 'exists', 'value': True}],
            action='auto_approve',
        )
        two = row(
            'two',
            tool='t',
            action='deny',
            arg_match=[
                {'path': 'a', 'op': 'exists', 'value': True},
                {'path': 'b', 'op': 'exists', 'value': True},
            ],
        )
        d = ap.evaluate_approval_policy(
            policies(one, two), ctx(tool='t', args={'a': 1, 'b': 2})
        )
        assert d.policy_id == 'two'

    def test_a_non_matching_specific_row_does_not_shadow_a_general_one(self):
        ps = policies(
            row('specific', tool='aws_s3_put', agent='other', action='deny'),
            row('general', tool='aws_s3_*', action='auto_approve'),
        )
        assert (
            ap.evaluate_approval_policy(ps, ctx(agent='agent-1')).policy_id == 'general'
        )

    def test_lower_priority_number_wins_a_specificity_tie(self):
        ps = policies(
            row('late', tool='t', priority=900, action='deny'),
            row('early', tool='t', priority=10, action='auto_approve'),
        )
        assert ap.evaluate_approval_policy(ps, ctx(tool='t')).policy_id == 'early'

    @pytest.mark.parametrize(
        'actions,winner',
        [
            (('deny', 'require_approval', 'auto_approve'), 'deny'),
            (('require_approval', 'auto_approve'), 'require_approval'),
            (('auto_approve', 'deny'), 'deny'),
        ],
    )
    def test_action_tie_break_prefers_the_safest(self, actions, winner):
        rows = [row(f'p-{a}', tool='t', action=a) for a in actions]
        for perm in itertools.permutations(rows):
            d = ap.evaluate_approval_policy(policies(*perm), ctx(tool='t'))
            assert d.action == winner

    def test_identical_rows_resolve_by_policy_id_for_determinism(self):
        a, b = row('aaa', tool='t'), row('bbb', tool='t')
        assert (
            ap.evaluate_approval_policy(policies(a, b), ctx(tool='t')).policy_id
            == 'aaa'
        )
        assert (
            ap.evaluate_approval_policy(policies(b, a), ctx(tool='t')).policy_id
            == 'aaa'
        )


# ---------------------------------------------------------------------------
# properties
# ---------------------------------------------------------------------------
TOOLS = ['aws_s3_put', 'aws_s3_get', 'aws_ec2_stop', 'jira_create', 'noop']
AGENTS = ['agent-1', 'agent-2', 'agent-3']
RISKS = ['low', 'medium', 'high', 'critical']
ACTIONS = ['require_approval', 'auto_approve', 'deny']

tool_sel = st.sampled_from(
    ['*', 'aws_*', 'aws_s3_*', 'aws_s3_put', 'jira_create', 'noop', 'aws_ec2_*']
)
agent_sel = st.sampled_from(['*'] + AGENTS)
risk_sel = st.sampled_from(['*'] + RISKS)


@st.composite
def policy_rows(draw, min_size=0, max_size=8):
    n = draw(st.integers(min_value=min_size, max_value=max_size))
    out = []
    for i in range(n):
        out.append(
            row(
                f'p{i:02d}',
                action=draw(st.sampled_from(ACTIONS)),
                agent=draw(agent_sel),
                tool=draw(tool_sel),
                risk=draw(risk_sel),
                priority=draw(st.sampled_from([0, 10, 500, 1000])),
                enabled=draw(st.booleans()),
            )
        )
    return out


contexts = st.builds(
    lambda t, a, r: ctx(tool=t, agent=a, risk=r),
    st.sampled_from(TOOLS),
    st.sampled_from(AGENTS),
    st.sampled_from([None] + RISKS),
)

PROP = settings(
    max_examples=200, deadline=None, suppress_health_check=[HealthCheck.too_slow]
)


class TestProperties:
    @PROP
    @given(rows=policy_rows(), c=contexts, seed=st.randoms(use_true_random=False))
    def test_decision_is_independent_of_input_order(self, rows, c, seed):
        shuffled = list(rows)
        seed.shuffle(shuffled)
        a = ap.evaluate_approval_policy(policies(*rows), c)
        b = ap.evaluate_approval_policy(policies(*shuffled), c)
        assert a == b

    @PROP
    @given(rows=policy_rows(), c=contexts)
    def test_the_winner_is_always_an_enabled_matching_row(self, rows, c):
        d = ap.evaluate_approval_policy(policies(*rows), c)
        if d.action == 'none':
            return
        winner = next(r for r in rows if r['policyId'] == d.policy_id)
        assert winner['enabled'] is True
        assert d.action == winner['action']
        sel = winner['selector']
        assert sel['agentId'] in ('*', c.agent_id)
        assert sel['riskClass'] in ('*', c.risk_class)
        tool = sel['toolName']
        assert tool == '*' or (
            c.tool_name.startswith(tool[:-1])
            if tool.endswith('*')
            else tool == c.tool_name
        )

    @PROP
    @given(rows=policy_rows(), c=contexts)
    def test_no_enabled_matching_row_means_none(self, rows, c):
        d = ap.evaluate_approval_policy(policies(*rows), c)
        matching = [
            r
            for r in rows
            if r['enabled']
            and r['selector']['agentId'] in ('*', c.agent_id)
            and r['selector']['riskClass'] in ('*', c.risk_class)
            and (
                r['selector']['toolName'] == '*'
                or (
                    c.tool_name.startswith(r['selector']['toolName'][:-1])
                    if r['selector']['toolName'].endswith('*')
                    else r['selector']['toolName'] == c.tool_name
                )
            )
        ]
        assert (d.action == 'none') == (not matching)

    @PROP
    @given(rows=policy_rows(min_size=1), c=contexts)
    def test_no_other_matching_row_is_strictly_more_specific_than_the_winner(
        self, rows, c
    ):
        ps = policies(*rows)
        d = ap.evaluate_approval_policy(ps, c)
        if d.action == 'none':
            return
        for p in ps:
            if p.enabled and ap.selector_matches(p.selector, c):
                assert ap.specificity(p.selector) <= d.specificity

    @PROP
    @given(c=contexts, tool=tool_sel, base=st.sampled_from(ACTIONS))
    def test_a_more_specific_row_beats_the_wildcard_default_whatever_the_actions(
        self, c, tool, base
    ):
        specific = row(
            'specific',
            tool=c.tool_name,
            action='auto_approve' if base == 'deny' else 'deny',
            priority=1000,
        )
        default = row('default', action=base, priority=0)
        d = ap.evaluate_approval_policy(policies(default, specific), c)
        assert d.policy_id == 'specific'

    @PROP
    @given(
        c=contexts, extra=st.sets(st.sampled_from(ACTIONS), min_size=2), data=st.data()
    )
    def test_equal_selector_and_priority_resolves_deny_then_require_then_auto(
        self, c, extra, data
    ):
        rows = [row(f'x-{a}', tool=c.tool_name, action=a) for a in sorted(extra)]
        rows = data.draw(st.permutations(rows))
        d = ap.evaluate_approval_policy(policies(*rows), c)
        rank = {'deny': 0, 'require_approval': 1, 'auto_approve': 2}
        assert d.action == min(extra, key=rank.__getitem__)

    @PROP
    @given(
        garbage=st.recursive(
            st.none() | st.booleans() | st.integers() | st.text(max_size=8),
            lambda kids: st.lists(kids, max_size=3)
            | st.dictionaries(st.text(max_size=8), kids, max_size=4),
            max_leaves=12,
        )
    )
    def test_arbitrary_garbage_never_raises_and_never_becomes_a_policy(self, garbage):
        assert ap.parse_policy(garbage) is None

    @PROP
    @given(
        rows=policy_rows(min_size=1),
        c=contexts,
        junk=st.lists(
            st.one_of(
                st.none(),
                st.integers(),
                st.text(max_size=5),
                st.just({'action': 'auto_approve'}),
            ),
            max_size=4,
        ),
    )
    def test_malformed_rows_cannot_widen_access(self, rows, c, junk):
        clean = ap.evaluate_approval_policy(policies(*rows), c)
        parsed, rejected = ap.parse_policies(rows + junk)
        assert rejected == len(junk)
        assert ap.evaluate_approval_policy(parsed, c) == clean

    @PROP
    @given(
        c=contexts,
        args=st.recursive(
            st.none() | st.booleans() | st.integers() | st.text(max_size=4),
            lambda kids: st.lists(kids, max_size=3)
            | st.dictionaries(st.text(max_size=4), kids, max_size=3),
            max_leaves=8,
        ),
    )
    def test_evaluate_never_raises_for_odd_args(self, c, args):
        ps = policies(row(arg_match=[{'path': 'a.b', 'op': 'eq', 'value': 'x'}]))
        ap.evaluate_approval_policy(
            ps, ap.PolicyContext(c.agent_id, c.tool_name, c.risk_class, args, ORG)
        )


# ---------------------------------------------------------------------------
# interim risk-class map (D3)
# ---------------------------------------------------------------------------
class TestRiskClassMap:
    def test_map_values_are_valid_risk_classes(self):
        for value in {
            **ap.INTERIM_TOOL_RISK_CLASSES,
            **ap.INTERIM_CATEGORY_RISK_CLASSES,
        }.values():
            assert value in ap.RISK_CLASSES

    def test_exact_tool_name_wins_over_category(self):
        name = next(iter(ap.INTERIM_TOOL_RISK_CLASSES))
        assert (
            ap.resolve_risk_class(name, ['read']) == ap.INTERIM_TOOL_RISK_CLASSES[name]
        )

    def test_category_fallback_takes_the_highest_risk(self):
        assert ap.resolve_risk_class('unmapped_tool_xyz', ['read', 'delete']) == 'high'

    def test_unknown_tool_without_categories_has_no_class(self):
        assert ap.resolve_risk_class('unmapped_tool_xyz') is None
        assert ap.resolve_risk_class('') is None

    def test_name_lookup_folds_case_and_hyphens(self):
        name = next(iter(ap.INTERIM_TOOL_RISK_CLASSES))
        assert (
            ap.resolve_risk_class(name.upper().replace('_', '-'))
            == ap.INTERIM_TOOL_RISK_CLASSES[name]
        )

    def test_trailing_glob_entries_apply_with_the_longest_prefix_first(self):
        table = {'aws_*': 'medium', 'aws_s3_delete_*': 'high'}
        assert ap.resolve_risk_class('aws_s3_delete_object', tool_map=table) == 'high'
        assert ap.resolve_risk_class('aws_s3_get_object', tool_map=table) == 'medium'


class TestAsScalarFloats:
    @pytest.mark.parametrize('bad', [float('nan'), float('inf'), float('-inf')])
    def test_non_finite_floats_are_rejected(self, bad):
        assert ap._as_scalar(bad) is ap._BAD

    @pytest.mark.parametrize('good', [0.0, -1.5, 3.25, 1e308])
    def test_finite_floats_pass_through(self, good):
        assert ap._as_scalar(good) == good
