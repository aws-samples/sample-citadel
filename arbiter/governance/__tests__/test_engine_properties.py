"""Hypothesis property tests for covering-unit selection and decisions.

Every property calls ``GovernanceEngine.evaluate`` (the public entry point) and
asserts on the finding it returns. Nothing here uses a leading-underscore
engine function, and no assertion can hold without the engine running.

Properties (see docs/GOVERNANCE_POLICY_MODEL.md, sections 3 and 4):

* The generated units really cover the request (guards against a vacuous
  generator).
* Selection does not depend on the order of the unit list.
* Two units with equal specificity and different ``unit_id`` values resolve to
  the lexicographically smaller ``unit_id``, in either list order.
* A unit with more conditions beats a wildcard unit, even when the wildcard
  has the smaller ``unit_id``.
* The decision is always one of the members the engine constructs: PERMIT,
  DENY, or ESCALATE.
* With no covering unit the engine returns the residual-authority DENY.

Scope of the order-independence property: the evaluation here has no
composition contract. Under a contract whose sovereign is the target agent,
``scope_evaluated`` follows list order (engine.py:470-472); that is documented,
not asserted here.
"""
from __future__ import annotations

import os
import sys

from hypothesis import HealthCheck, given, settings, strategies as st

# Add the project root so ``from arbiter.governance...`` resolves when pytest
# is run from the repo root (matches test_engine.py).
_PROJECT_ROOT = os.path.abspath(
    os.path.join(os.path.dirname(__file__), "..", "..", "..")
)
if _PROJECT_ROOT not in sys.path:
    sys.path.insert(0, _PROJECT_ROOT)

from arbiter.governance.engine import GovernanceEngine  # noqa: E402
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

_SETTINGS = settings(
    max_examples=150,
    deadline=None,
    suppress_health_check=[HealthCheck.too_slow],
)

_ACTIONS = ["invoke_agent", "execute_tool", "create_agent"]
_DOMAINS = ["payment", "fraud", "identity"]
_AGENTS = ["alice", "bob", "carol"]
_STR_KEYS = ["env", "tier", "region"]
_STR_VALUES = ["a", "b", "c"]

# The decisions GovernanceEngine.evaluate constructs on its own. HALT and
# REQUIRE_APPROVAL exist on the enum but only enter a finding through a
# case-law resolution (docs/GOVERNANCE_POLICY_MODEL.md, section 4).
_CONSTRUCTED = {
    ArbitrationDecision.PERMIT,
    ArbitrationDecision.DENY,
    ArbitrationDecision.ESCALATE,
}

_unit_ids = st.text(alphabet="abcdXYZ0189_-", min_size=1, max_size=5)


# ---------------------------------------------------------------------------
# Generators
# ---------------------------------------------------------------------------


@st.composite
def requests(draw) -> DispatchRequest:
    """A request whose context always carries every string key, and sometimes
    a numeric ``amount``."""
    context = {k: draw(st.sampled_from(_STR_VALUES)) for k in _STR_KEYS}
    if draw(st.booleans()):
        context["amount"] = draw(st.integers(min_value=0, max_value=1000))
    requester, target = draw(
        st.lists(st.sampled_from(_AGENTS), min_size=2, max_size=2, unique=True)
    )
    return DispatchRequest(
        requesting_agent_id=requester,
        target_agent_id=target,
        action_type=draw(st.sampled_from(_ACTIONS)),
        domain=draw(st.sampled_from(_DOMAINS)),
        workflow_id="wf-prop",
        agent_use_id="use-prop",
        context=context,
    )


@st.composite
def widened_scopes(draw, request: DispatchRequest) -> AuthorityScope:
    """Start from the exact scope of ``request``, then widen it.

    Widening replaces ``decision_type`` / ``domain`` with ``*``, drops some
    conditions, and loosens the ``amount`` limit. Every result covers
    ``request`` by construction.
    """
    keys = draw(st.lists(st.sampled_from(_STR_KEYS), unique=True, max_size=3))
    conditions = {k: request.context[k] for k in keys}
    limits: dict = {}
    if "amount" in request.context and draw(st.booleans()):
        limits["amount"] = request.context["amount"] + draw(
            st.integers(min_value=0, max_value=50)
        )
    return AuthorityScope(
        decision_type=draw(st.sampled_from([request.action_type, "*"])),
        domain=draw(st.sampled_from([request.domain, "*"])),
        conditions=conditions,
        limits=limits,
    )


@st.composite
def covered_scenarios(draw) -> tuple[DispatchRequest, list[AuthorityUnit]]:
    """One request plus 2 to 5 distinct units that all cover it."""
    request = draw(requests())
    ids = draw(st.lists(_unit_ids, min_size=2, max_size=5, unique=True))
    units = [
        AuthorityUnit(
            unit_id=unit_id,
            agent_id=draw(st.sampled_from([request.requesting_agent_id, "*"])),
            scope=draw(widened_scopes(request)),
        )
        for unit_id in ids
    ]
    return request, units


def _engine(units: list[AuthorityUnit]) -> GovernanceEngine:
    return GovernanceEngine(units, [], [])


def _summary(finding) -> tuple:
    """The deterministic part of a finding (ids and timestamps are random)."""
    return (
        finding.decision,
        finding.reason,
        finding.scope_evaluated,
        finding.residual_authority_denial,
    )


# ---------------------------------------------------------------------------
# Covering units: the generator is not vacuous
# ---------------------------------------------------------------------------


@_SETTINGS
@given(scenario=covered_scenarios())
def test_every_generated_unit_alone_permits_the_request(scenario) -> None:
    request, units = scenario
    for unit in units:
        finding = _engine([unit]).evaluate(request)
        assert finding.decision == ArbitrationDecision.PERMIT
        assert finding.scope_evaluated == unit.unit_id
        assert finding.reason == f"scope_match:{unit.unit_id}"


# ---------------------------------------------------------------------------
# Order independence
# ---------------------------------------------------------------------------


@_SETTINGS
@given(scenario=covered_scenarios(), data=st.data())
def test_selection_does_not_depend_on_unit_order(scenario, data) -> None:
    request, units = scenario
    shuffled = data.draw(st.permutations(units))

    original = _engine(units).evaluate(request)
    reordered = _engine(shuffled).evaluate(request)

    assert original.decision == ArbitrationDecision.PERMIT
    assert original.scope_evaluated in {u.unit_id for u in units}
    assert _summary(reordered) == _summary(original)


# ---------------------------------------------------------------------------
# Tie-break totality
# ---------------------------------------------------------------------------


@st.composite
def equal_specificity_pairs(draw):
    """Two covering units with the same specificity and different ids."""
    request = draw(requests())
    id_a, id_b = draw(st.lists(_unit_ids, min_size=2, max_size=2, unique=True))
    specificity = draw(st.integers(min_value=0, max_value=3))

    def unit(unit_id: str) -> AuthorityUnit:
        keys = draw(
            st.lists(
                st.sampled_from(_STR_KEYS),
                unique=True,
                min_size=specificity,
                max_size=specificity,
            )
        )
        return AuthorityUnit(
            unit_id=unit_id,
            agent_id=draw(st.sampled_from([request.requesting_agent_id, "*"])),
            scope=AuthorityScope(
                decision_type=draw(st.sampled_from([request.action_type, "*"])),
                domain=draw(st.sampled_from([request.domain, "*"])),
                conditions={k: request.context[k] for k in keys},
            ),
        )

    return request, unit(id_a), unit(id_b)


@_SETTINGS
@given(pair=equal_specificity_pairs())
def test_equal_specificity_resolves_to_smaller_unit_id_in_either_order(
    pair,
) -> None:
    request, first, second = pair
    assert first.unit_id != second.unit_id
    expected = min(first.unit_id, second.unit_id)

    for ordering in ([first, second], [second, first]):
        finding = _engine(ordering).evaluate(request)
        assert finding.decision == ArbitrationDecision.PERMIT
        assert finding.scope_evaluated == expected
        assert finding.reason == f"scope_match:{expected}"


# ---------------------------------------------------------------------------
# A narrower unit beats a wildcard
# ---------------------------------------------------------------------------


@st.composite
def narrow_versus_wildcard(draw):
    """A pinned unit with ``k`` conditions against a ``*``/``*`` unit whose
    conditions are a strict subset. The narrow unit gets the larger unit_id,
    so a selection that ignored specificity would pick the wildcard."""
    request = draw(requests())
    low_id, high_id = sorted(
        draw(st.lists(_unit_ids, min_size=2, max_size=2, unique=True))
    )
    k = draw(st.integers(min_value=1, max_value=3))
    narrow_keys = draw(
        st.lists(st.sampled_from(_STR_KEYS), unique=True, min_size=k, max_size=k)
    )
    wildcard_keys = draw(
        st.lists(st.sampled_from(narrow_keys), unique=True, max_size=k - 1)
    )
    narrow = AuthorityUnit(
        unit_id=high_id,
        agent_id=request.requesting_agent_id,
        scope=AuthorityScope(
            decision_type=request.action_type,
            domain=request.domain,
            conditions={key: request.context[key] for key in narrow_keys},
        ),
    )
    wildcard = AuthorityUnit(
        unit_id=low_id,
        agent_id=draw(st.sampled_from([request.requesting_agent_id, "*"])),
        scope=AuthorityScope(
            decision_type="*",
            domain="*",
            conditions={key: request.context[key] for key in wildcard_keys},
        ),
    )
    return request, narrow, wildcard


@_SETTINGS
@given(case=narrow_versus_wildcard(), data=st.data())
def test_narrower_unit_beats_wildcard_even_with_larger_unit_id(
    case, data
) -> None:
    request, narrow, wildcard = case
    assert wildcard.unit_id < narrow.unit_id
    units = data.draw(st.permutations([narrow, wildcard]))

    finding = _engine(units).evaluate(request)

    assert finding.decision == ArbitrationDecision.PERMIT
    assert finding.scope_evaluated == narrow.unit_id


# ---------------------------------------------------------------------------
# Decisions are constructed members
# ---------------------------------------------------------------------------


@st.composite
def constitutional_layers(draw, request: DispatchRequest):
    rules = []
    for _ in range(draw(st.integers(min_value=0, max_value=3))):
        operator = draw(
            st.sampled_from(
                ["eq", "neq", "exists", "not_exists", "gt", "lt", "unknown_op"]
            )
        )
        if operator in ("gt", "lt"):
            # Numeric operands only: the engine raises on str vs int compare.
            rules.append(
                {
                    "field": "amount",
                    "operator": operator,
                    "value": draw(st.integers(min_value=0, max_value=1000)),
                }
            )
        else:
            rules.append(
                {
                    "field": draw(st.sampled_from(_STR_KEYS + ["audit.missing"])),
                    "operator": operator,
                    "value": draw(st.sampled_from(_STR_VALUES)),
                }
            )
    if not rules:
        return []
    return [ConstitutionalLayer(layer_id="layer-prop", layer_type="global", rules=rules)]


@st.composite
def full_scenarios(draw):
    """Units (covering or not), optional contract, case law, and layers."""
    request = draw(requests())
    units = []
    ids = draw(st.lists(_unit_ids, min_size=0, max_size=5, unique=True))
    for unit_id in ids:
        if draw(st.booleans()):
            scope = draw(widened_scopes(request))
        else:
            # A unit pinned to something the request does not match.
            scope = AuthorityScope(
                decision_type=draw(st.sampled_from(_ACTIONS)),
                domain=draw(st.sampled_from(_DOMAINS)),
                conditions={"env": draw(st.sampled_from(_STR_VALUES))},
            )
        units.append(
            AuthorityUnit(
                unit_id=unit_id,
                agent_id=draw(
                    st.sampled_from(
                        [request.requesting_agent_id, request.target_agent_id, "*"]
                    )
                ),
                scope=scope,
            )
        )

    contracts = []
    if draw(st.booleans()):
        contracts.append(
            CompositionContract(
                contract_id="contract-prop",
                party_a=request.requesting_agent_id,
                party_b=request.target_agent_id,
                authority_precedence=draw(
                    st.sampled_from(
                        [request.requesting_agent_id, request.target_agent_id, "none"]
                    )
                ),
                conflict_resolution=draw(st.sampled_from(list(ConflictResolution))),
                escalation_path="arn:aws:sns:us-east-1:000000000000:prop",
            )
        )

    case_law = [
        CaseLawEntry(
            case_id=f"case-{i}",
            pattern=draw(
                st.sampled_from(
                    [
                        {},
                        {"domain": request.domain},
                        {"env": request.context["env"]},
                        # Cannot match: no request carries this domain, so the
                        # decision comes from the engine pipeline, not from
                        # echoing the drawn case-law resolution.
                        {"domain": "no-such-domain"},
                    ]
                )
            ),
            resolution=draw(st.sampled_from(sorted(_CONSTRUCTED, key=str))),
            encoded_at="2026-01-01T00:00:00Z",
            encoded_by="prop",
            precedence=draw(st.integers(min_value=0, max_value=5)),
        )
        for i in range(draw(st.integers(min_value=0, max_value=2)))
    ]

    # Unconfirmed-state keys name a scope condition so the reduction can fire.
    if draw(st.booleans()):
        request.context["unconfirmed_env"] = True

    layers = draw(constitutional_layers(request))
    return request, units, contracts, case_law, layers


@_SETTINGS
@given(scenario=full_scenarios())
def test_decision_is_always_a_constructed_member(scenario) -> None:
    request, units, contracts, case_law, layers = scenario

    finding = GovernanceEngine(units, contracts, case_law, layers).evaluate(request)

    assert isinstance(finding.decision, ArbitrationDecision)
    assert finding.decision in _CONSTRUCTED
    assert finding.decision not in (
        ArbitrationDecision.HALT,
        ArbitrationDecision.REQUIRE_APPROVAL,
    )
    assert finding.reason


# ---------------------------------------------------------------------------
# Residual authority
# ---------------------------------------------------------------------------


@_SETTINGS
@given(request=requests(), ids=st.lists(_unit_ids, min_size=1, max_size=4, unique=True))
def test_no_covering_unit_yields_residual_authority_denial(request, ids) -> None:
    other_action = next(a for a in _ACTIONS if a != request.action_type)
    units = [
        AuthorityUnit(
            unit_id=unit_id,
            agent_id=request.requesting_agent_id,
            scope=AuthorityScope(decision_type=other_action, domain="*"),
        )
        for unit_id in ids
    ]

    finding = _engine(units).evaluate(request)

    assert finding.decision == ArbitrationDecision.DENY
    assert finding.residual_authority_denial is True
    assert finding.reason == "residual_authority_denial:no_scope_covers_action"
    assert finding.scope_evaluated is None
