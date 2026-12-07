"""CIT-642: ``project_for_requesting_agent`` keeps only the rows one agent's
tool checks can reach.

The worker hands a governance snapshot to the agent's own (untrusted) code. The
child only ever evaluates ``requesting_agent_id=<its agent>``,
``action_type='invoke_tool'`` and ``target_agent_id='tool:<name>'``, so rows the
engine cannot reach for that request must not be in the file.

The equivalence property runs the real ``GovernanceEngine`` on the full and the
projected state and compares the decision-bearing fields.
"""
from __future__ import annotations

import copy
import os
import sys
from dataclasses import replace

from hypothesis import HealthCheck, event, given, settings, strategies as st

_PROJECT_ROOT = os.path.abspath(
    os.path.join(os.path.dirname(__file__), '..', '..', '..')
)
if _PROJECT_ROOT not in sys.path:
    sys.path.insert(0, _PROJECT_ROOT)

from arbiter.governance.engine import GovernanceEngine  # noqa: E402
from arbiter.governance.hierarchy import (  # noqa: E402
    GovernanceState,
    project_for_requesting_agent,
)
from arbiter.governance.models import (  # noqa: E402
    ArbitrationDecision,
    AuthorityScope,
    AuthorityUnit,
    CaseLawEntry,
    CompositionContract,
    ConflictResolution,
    ConstitutionalLayer,
    DispatchRequest,
)

AGENT = 'agent-a'
OTHER = 'agent-b'


def _unit(unit_id, agent_id, domain='*', registry_id='app-1'):
    return AuthorityUnit(
        unit_id=unit_id, agent_id=agent_id,
        scope=AuthorityScope(decision_type='invoke_tool', domain=domain),
        registry_id=registry_id,
    )


def _contract(contract_id, a, b):
    return CompositionContract(
        contract_id=contract_id, party_a=a, party_b=b,
        authority_precedence=a, invariants=[f'invariant-of-{contract_id}'],
    )


def _case(case_id, pattern, encoded_by='operator@example.invalid'):
    return CaseLawEntry(
        case_id=case_id, pattern=pattern, resolution=ArbitrationDecision.DENY,
        encoded_at='2026-01-01T00:00:00Z', encoded_by=encoded_by,
    )


_LAYER = ConstitutionalLayer(
    layer_id='global-constitution', layer_type='global',
    applies_to=['someone-else'], rules=[{'field': 'x', 'operator': 'exists'}],
)


def _state(**kw):
    base = dict(
        authority_units=[], composition_contracts=[], case_law=[],
        constitutional_layers=[_LAYER], loaded_at=12.0, registry_id=None,
        enforcement_mode='shadow', effective_at='2026-02-02T00:00:00Z',
    )
    base.update(kw)
    return GovernanceState(**base)


def _ids(rows, attr):
    return {getattr(r, attr) for r in rows}


class TestAuthorityUnits:
    def test_keeps_own_wildcard_and_tool_units_and_drops_other_agents(self):
        state = _state(authority_units=[
            _unit('own', AGENT), _unit('star', '*'), _unit('tool', 'tool:echo'),
            _unit('other', OTHER, registry_id='app-org-b'),
            _unit('fabricator-app-org-b-create-agents', 'fabricator', registry_id='app-org-b'),
        ])

        projected = project_for_requesting_agent(state, AGENT)

        assert _ids(projected.authority_units, 'unit_id') == {'own', 'star', 'tool'}

    def test_unknown_agent_gets_only_wildcard_and_tool_units(self):
        state = _state(authority_units=[
            _unit('own', AGENT), _unit('star', '*'), _unit('tool', 'tool:echo'),
        ])

        projected = project_for_requesting_agent(state, 'nobody')

        assert _ids(projected.authority_units, 'unit_id') == {'star', 'tool'}


class TestContracts:
    def test_keeps_agent_tool_pair_in_either_order(self):
        state = _state(composition_contracts=[
            _contract('c1', AGENT, 'tool:echo'),
            _contract('c2', 'tool:echo', AGENT),
        ])

        projected = project_for_requesting_agent(state, AGENT)

        assert _ids(projected.composition_contracts, 'contract_id') == {'c1', 'c2'}

    def test_drops_contracts_between_other_agents_and_for_other_agents_tools(self):
        state = _state(composition_contracts=[
            _contract('foreign', OTHER, 'agent-b2'),
            _contract('foreign-tool', OTHER, 'tool:echo'),
            _contract('agent-agent', AGENT, OTHER),
        ])

        projected = project_for_requesting_agent(state, AGENT)

        assert projected.composition_contracts == []

    def test_keeps_domain_pair_contract_between_the_agents_and_a_tools_domains(self):
        state = _state(
            authority_units=[
                _unit('own', AGENT, domain='payment'),
                _unit('tool', 'tool:echo', domain='fraud'),
                _unit('other', OTHER, domain='hr'),
            ],
            composition_contracts=[
                _contract('pay-fraud', 'payment', 'fraud'),
                _contract('fraud-pay', 'fraud', 'payment'),
                _contract('hr-fraud', 'hr', 'fraud'),
                _contract('hr-pay', 'hr', 'payment'),
            ],
        )

        projected = project_for_requesting_agent(state, AGENT)

        assert _ids(projected.composition_contracts, 'contract_id') == {
            'pay-fraud', 'fraud-pay',
        }


class TestCaseLaw:
    def test_keeps_generic_own_and_tool_scoped_entries(self):
        state = _state(case_law=[
            _case('generic', {}),
            _case('env', {'env': 'prod'}),
            _case('own', {'requesting_agent_id': AGENT}),
            _case('invoke', {'action_type': 'invoke_tool'}),
            _case('tool', {'target_agent_id': 'tool:echo'}),
            _case('all', {
                'requesting_agent_id': AGENT, 'action_type': 'invoke_tool',
                'target_agent_id': 'tool:echo',
            }),
        ])

        projected = project_for_requesting_agent(state, AGENT)

        assert _ids(projected.case_law, 'case_id') == {
            'generic', 'env', 'own', 'invoke', 'tool', 'all',
        }

    def test_drops_entries_pinned_to_another_agent_action_or_target(self):
        state = _state(case_law=[
            _case('other-agent', {'requesting_agent_id': OTHER}),
            _case('other-action', {'action_type': 'invoke_agent'}),
            _case('agent-target', {'target_agent_id': OTHER}),
            _case('list-valued', {'requesting_agent_id': [AGENT]}),
        ])

        projected = project_for_requesting_agent(state, AGENT)

        assert projected.case_law == []

    def test_blanks_encoded_by_on_kept_entries_without_touching_the_input(self):
        original = _case('generic', {})
        state = _state(case_law=[original])

        projected = project_for_requesting_agent(state, AGENT)

        assert [e.encoded_by for e in projected.case_law] == ['']
        assert original.encoded_by == 'operator@example.invalid'


class TestEverythingElseIsUnchanged:
    def test_layers_mode_cutoff_and_scalars_are_kept(self):
        state = _state()

        projected = project_for_requesting_agent(state, AGENT)

        (layer,) = projected.constitutional_layers
        assert (layer.layer_id, layer.layer_type, layer.rules, layer.parent_layer_id) == (
            _LAYER.layer_id, _LAYER.layer_type, _LAYER.rules, _LAYER.parent_layer_id,
        )
        assert projected.enforcement_mode == 'shadow'
        assert projected.effective_at == '2026-02-02T00:00:00Z'
        assert projected.loaded_at == 12.0
        assert projected.registry_id is None

    def test_input_state_is_not_mutated(self):
        state = _state(
            authority_units=[_unit('own', AGENT), _unit('other', OTHER)],
            composition_contracts=[_contract('foreign', OTHER, 'agent-b2')],
            case_law=[_case('x', {'requesting_agent_id': OTHER}), _case('y', {})],
        )
        before = copy.deepcopy(state)

        projected = project_for_requesting_agent(state, AGENT)

        assert projected is not state
        assert state == before


class TestFieldsTheEngineNeverReadsAreBlanked:
    """``applies_to``, ``scope_of_applicability`` and ``delegation_source`` are
    read by the loader and the seed tools only, never by the engine or by the
    child's gates, so the projection does not hand them to agent code."""

    def test_delegation_source_is_blanked_on_kept_units(self):
        unit = _unit('own', AGENT)
        unit.delegation_source = 'grantor-in-another-application'
        state = _state(authority_units=[unit])

        projected = project_for_requesting_agent(state, AGENT)

        assert [u.delegation_source for u in projected.authority_units] == [None]
        assert unit.delegation_source == 'grantor-in-another-application'

    def test_scope_of_applicability_is_blanked_on_kept_case_law(self):
        entry = _case('generic', {})
        entry.scope_of_applicability = {'org': 'org-b'}
        state = _state(case_law=[entry])

        projected = project_for_requesting_agent(state, AGENT)

        assert [e.scope_of_applicability for e in projected.case_law] == [{}]
        assert entry.scope_of_applicability == {'org': 'org-b'}

    def test_applies_to_is_blanked_on_layers_and_the_rest_of_the_layer_is_kept(self):
        projected = project_for_requesting_agent(_state(), AGENT)

        (layer,) = projected.constitutional_layers
        assert layer.applies_to == []
        assert layer.rules == _LAYER.rules
        assert _LAYER.applies_to == ['someone-else']


# ---------------------------------------------------------------------------
# Equivalence: the engine decides the same on the full and the projected state
# ---------------------------------------------------------------------------

_SETTINGS = settings(
    max_examples=1000, deadline=None, suppress_health_check=[HealthCheck.too_slow],
)
_AGENTS = ['agent-a', 'agent-b', 'agent-c']
_TOOLS = ['tool:echo', 'tool:search']
_DOMAINS = ['payment', 'fraud', 'hr']
_PARTIES = _AGENTS + _TOOLS + _DOMAINS
_ACTIONS = ['invoke_tool', 'invoke_agent']
_ENV = ['a', 'b']


@st.composite
def _scopes(draw):
    conditions = {}
    if draw(st.booleans()):
        conditions['env'] = draw(st.sampled_from(_ENV))
    limits = {}
    if draw(st.booleans()):
        limits['amount'] = draw(st.integers(min_value=0, max_value=100))
    return AuthorityScope(
        decision_type=draw(st.sampled_from(['invoke_tool', '*', 'invoke_agent'])),
        domain=draw(st.sampled_from(_DOMAINS + ['*'])),
        conditions=conditions, limits=limits,
    )


@st.composite
def _worlds(draw, request=None):
    """A random hierarchy; with ``request`` it is built around that request.

    The extra rows put the request on the engine's contract path (CIT-642
    review): units that cover it, owned by its agent, its tool or ``*``, and in
    about half the examples an agent-tool contract. The noise rows of other
    agents and applications stay.
    """
    units = [
        AuthorityUnit(
            unit_id=f'u{i}',
            agent_id=draw(st.sampled_from(_AGENTS + _TOOLS + ['*'])),
            scope=draw(_scopes()),
            revoked=draw(st.booleans()) and draw(st.booleans()),
            registry_id=draw(st.sampled_from(['app-1', 'app-2', '*GLOBAL*'])),
        )
        for i in range(draw(st.integers(min_value=0, max_value=7)))
    ]
    contracts = [
        CompositionContract(
            contract_id=f'c{i}',
            party_a=draw(st.sampled_from(_PARTIES)),
            party_b=draw(st.sampled_from(_PARTIES)),
            authority_precedence=draw(st.sampled_from(_PARTIES + ['none'])),
            conflict_resolution=draw(st.sampled_from(list(ConflictResolution))),
            scope=draw(_scopes()),
        )
        for i in range(draw(st.integers(min_value=0, max_value=4)))
    ]
    patterns = st.fixed_dictionaries(
        {},
        optional={
            'requesting_agent_id': st.sampled_from(_AGENTS),
            'target_agent_id': st.sampled_from(_AGENTS + _TOOLS),
            'action_type': st.sampled_from(_ACTIONS),
            'domain': st.sampled_from(_DOMAINS),
            'env': st.sampled_from(_ENV),
        },
    )
    case_law = [
        CaseLawEntry(
            case_id=f'case{i}', pattern=draw(patterns),
            resolution=draw(st.sampled_from(list(ArbitrationDecision))),
            encoded_at='2026-01-01T00:00:00Z', encoded_by='adjudicator',
            precedence=draw(st.integers(min_value=0, max_value=3)),
        )
        # Fewer noise entries when built around a request: a matching entry
        # answers before units and contracts are consulted.
        for i in range(draw(st.integers(
            min_value=0, max_value=4 if request is None else 1,
        )))
    ]
    layers = []
    if draw(st.booleans()):
        layers.append(ConstitutionalLayer(
            layer_id='layer', layer_type='global',
            rules=[{
                'field': 'env', 'operator': draw(st.sampled_from(['eq', 'neq', 'exists'])),
                'value': draw(st.sampled_from(_ENV)),
            }],
        ))
    if request is not None:
        units += draw(_covering_units(request))
        if draw(st.booleans()):
            # Last, so it wins over a noise contract for the same pair.
            contracts.append(draw(_agent_tool_contracts(request)))
    return GovernanceState(
        authority_units=units, composition_contracts=contracts,
        case_law=case_law, constitutional_layers=layers,
    )


@st.composite
def _covering_units(draw, request):
    """0-3 units owned by the agent, the target tool or ``*`` that cover ``request``."""
    agent, tool = request.requesting_agent_id, request.target_agent_id
    owners = [agent, agent, tool, tool, '*']
    units = []
    for i in range(draw(st.integers(min_value=0, max_value=3))):
        conditions = {}
        if draw(st.booleans()):
            conditions['env'] = request.context['env']
        units.append(AuthorityUnit(
            unit_id=f'x{i}',
            agent_id=draw(st.sampled_from(owners)),
            scope=AuthorityScope(
                decision_type=draw(st.sampled_from(['invoke_tool', '*'])),
                domain=draw(st.sampled_from([request.domain, '*'])),
                conditions=conditions,
            ),
            registry_id=draw(st.sampled_from(['app-1', 'app-2', '*GLOBAL*'])),
        ))
    return units


@st.composite
def _agent_tool_contracts(draw, request):
    agent, tool = request.requesting_agent_id, request.target_agent_id
    first, second = draw(st.sampled_from([(agent, tool), (tool, agent)]))
    other = draw(st.sampled_from([a for a in _AGENTS if a != agent]))
    return CompositionContract(
        contract_id='cx',
        party_a=first, party_b=second,
        authority_precedence=draw(st.sampled_from([agent, tool, 'none', other])),
        conflict_resolution=draw(st.sampled_from(list(ConflictResolution))),
        scope=draw(st.one_of(st.just(AuthorityScope('*', '*')), _scopes())),
        escalation_path=draw(st.sampled_from([None, 'queue-x'])),
    )


@st.composite
def _child_requests(draw):
    context = {'env': draw(st.sampled_from(_ENV))}
    if draw(st.booleans()):
        context['amount'] = draw(st.integers(min_value=0, max_value=150))
    if draw(st.booleans()):
        context['unconfirmed_env'] = True
    return DispatchRequest(
        requesting_agent_id=draw(st.sampled_from(_AGENTS)),
        target_agent_id=draw(st.sampled_from(_TOOLS)),
        action_type='invoke_tool',
        domain=draw(st.sampled_from(_DOMAINS)),
        workflow_id='wf', agent_use_id='use', context=context,
    )


def _decided(state, request):
    f = GovernanceEngine(
        authority_units=state.authority_units,
        composition_contracts=state.composition_contracts,
        case_law=state.case_law,
        constitutional_layers=state.constitutional_layers,
    ).evaluate(request)
    return (
        f.decision, f.reason, f.scope_evaluated, f.contract_evaluated,
        f.residual_authority_denial, f.escalation_target,
    )


@st.composite
def _scenarios(draw):
    """The request first, then a world built around it."""
    request = draw(_child_requests())
    return draw(_worlds(request)), request


@_SETTINGS
@given(scenario=_scenarios())
def test_engine_decides_the_same_on_the_full_and_the_projected_state(scenario):
    world, request = scenario
    decided = _decided(world, request)
    # Hypothesis statistics: which engine paths the property reaches.
    event('reason=' + decided[1].split(':')[0])
    event('contract_evaluated=' + str(decided[3] is not None))
    event('tool_unit_covers=' + str(any(
        u.agent_id == request.target_agent_id and u.is_valid() and u.scope.covers(request)
        for u in world.authority_units
    )))

    projected = project_for_requesting_agent(world, request.requesting_agent_id)

    assert _decided(projected, request) == decided


@_SETTINGS
@given(world=_worlds(), agent=st.sampled_from(_AGENTS))
def test_projection_leaks_no_row_pinned_to_another_agent(world, agent):
    projected = project_for_requesting_agent(world, agent)

    assert all(u.agent_id in (agent, '*') or u.agent_id.startswith('tool:')
               for u in projected.authority_units)
    assert all(e.encoded_by == '' for e in projected.case_law)
    assert all(
        e.pattern.get('requesting_agent_id', agent) == agent
        for e in projected.case_law
    )


def _with_noise_in_the_blanked_fields(world):
    """A copy of ``world`` whose three blanked fields hold values."""
    return replace(
        world,
        authority_units=[
            replace(u, delegation_source='noise-grantor') for u in world.authority_units
        ],
        case_law=[
            replace(e, scope_of_applicability={'noise': 'yes'}) for e in world.case_law
        ],
        constitutional_layers=[
            replace(layer, applies_to=['noise-agent', *_AGENTS])
            for layer in world.constitutional_layers
        ],
    )


@_SETTINGS
@given(scenario=_scenarios())
def test_blanked_fields_do_not_change_what_the_engine_decides(scenario):
    world, request = scenario
    noisy = _with_noise_in_the_blanked_fields(world)

    projected = project_for_requesting_agent(noisy, request.requesting_agent_id)

    assert _decided(projected, request) == _decided(noisy, request)
    assert all(u.delegation_source is None for u in projected.authority_units)
    assert all(e.scope_of_applicability == {} for e in projected.case_law)
    assert all(layer.applies_to == [] for layer in projected.constitutional_layers)
