"""
Authority model data structures for the Citadel governance layer.

Ported from the Agentic Fabric reference implementation (sample-agentic-fabric
src/governance/models.py) with Python 3.14-style type hints (PEP 604, PEP 585).

Implements the authority model from the Architecting Autonomy series:
- Authority Unit (Article 8: The Unit of Authority)
- Composition Contract (Article 9: Authority Composition)
- Control-Surface Band types (Article 11: Governance at Machine Speed)
- Arbitration patterns (Companion: The Arbitration Patterns)

All evaluation is deterministic. No LLM calls. No interpretation.
"""

from __future__ import annotations

import time
import uuid
from dataclasses import dataclass, field
from enum import Enum
from typing import Literal


# --- Enums ---


class ConflictResolution(str, Enum):
    HALT_AND_ESCALATE = "halt_and_escalate"
    DEFAULT_DENY = "default_deny"
    PRECEDENCE_RESOLUTION = "precedence_resolution"


class ArbitrationDecision(str, Enum):
    PERMIT = "permit"
    DENY = "deny"
    ESCALATE = "escalate"
    HALT = "halt"
    REQUIRE_APPROVAL = "require_approval"


class ScopeReductionReason(str, Enum):
    UNCONFIRMED_STATE = "unconfirmed_state"
    DOMAIN_BOUNDARY = "domain_boundary"
    ATTENUATION = "attenuation"


# --- Authority Scope (4-tuple) ---


@dataclass
class AuthorityScope:
    """
    Encodes what an agent is authorised to do.
    Four dimensions: decision_type, domain, conditions, limits.
    All fields must be evaluable without interpretation at runtime.
    """

    decision_type: str          # e.g. "invoke_agent", "execute_tool", "create_agent"
    domain: str                 # e.g. "payment", "fraud", "*" for wildcard
    conditions: dict = field(default_factory=dict)   # key-value predicates
    limits: dict = field(default_factory=dict)        # quantitative upper bounds

    def covers(self, request: "DispatchRequest") -> bool:
        """Deterministic scope evaluation (matches reference models.py:L49-L68)."""
        if self.decision_type != request.action_type and self.decision_type != "*":
            return False
        if self.domain != request.domain and self.domain != "*":
            return False
        for key, expected in self.conditions.items():
            actual = request.context.get(key)
            if actual != expected:
                return False
        for key, limit in self.limits.items():
            actual = request.context.get(key)
            if actual is not None and isinstance(actual, (int, float)) and actual > limit:
                return False
        return True

    @property
    def specificity(self) -> int:
        """How specific this scope is. Higher = more conditions + limits defined."""
        return len(self.conditions) + len(self.limits)


# --- Authority Unit (graph node) ---


@dataclass
class AuthorityUnit:
    """
    A single node in the authority graph.
    Six properties from Article 8: explicit, scoped, enforceable, delegable, observable, terminable.

    The ``registry_id`` field (Citadel-specific, per D2) scopes the unit to an
    application; ``"*GLOBAL*"`` denotes platform-wide authority.
    """

    unit_id: str
    agent_id: str
    scope: AuthorityScope
    delegation_source: str | None = None     # unit_id of the grantor
    can_redelegate: bool = False
    expiry_timestamp: float | None = None    # unix timestamp, None = no expiry
    revoked: bool = False
    risk_rating: Literal["low", "medium", "high"] = "low"
    registry_id: str | None = None                # per D2 and #9; '*GLOBAL*' for platform-wide. Renamed from app_id in PR 1 of AgentCore Registry governance retrofit.

    def is_valid(self) -> bool:
        """
        Check if authority unit is currently in force.

        Returns ``False`` if revoked OR ``expiry_timestamp`` is set and lies in
        the past. Revocation and expiry are independent invalidation sources.
        """
        if self.revoked:
            return False
        if self.expiry_timestamp is not None and time.time() > self.expiry_timestamp:
            return False
        return True


# --- Delegation Edge ---


@dataclass
class DelegationEdge:
    """
    Attenuation relationship between authority units.
    Delegated scope must be a subset of grantor's scope (monotonic).
    """

    edge_id: str
    grantor_unit_id: str
    grantee_agent_id: str
    delegated_scope: AuthorityScope
    allow_redelegation: bool = False
    attenuation_rules: list = field(default_factory=list)


# --- Composition Contract ---


@dataclass
class CompositionContract:
    """
    Governs what happens when two authority domains intersect.
    Four primitives from Article 9: conjunction, disjunction, delegation, precedence.

    The engine reads ``party_a``, ``party_b``, ``authority_precedence``,
    ``conflict_resolution``, ``scope`` and ``escalation_path``. ``invariants``
    and ``stop_rights`` are descriptive: they are loaded and shown in the
    Governance UI, but no engine step evaluates them. In particular
    ``stop_rights`` gives no party a unilateral stop today. Seed data sets
    both, so the write path does not refuse them. ``fail_closed`` is set by the
    loader in strict mode on a row that failed ``validate_contract``; the
    engine then denies every request the contract governs.
    """

    contract_id: str
    party_a: str                                # agent_id
    party_b: str                                # agent_id
    authority_precedence: str                   # party_a | party_b | "none"
    invariants: list = field(default_factory=list)      # descriptive; not evaluated
    conflict_resolution: ConflictResolution = ConflictResolution.DEFAULT_DENY
    stop_rights: list = field(default_factory=list)     # descriptive; not evaluated
    scope: AuthorityScope = field(default_factory=lambda: AuthorityScope("*", "*"))
    escalation_path: str | None = None          # SNS topic ARN or queue URL
    fail_closed: bool = False                   # loader flag: row failed validation under strict


# --- Constitutional Layer ---


@dataclass
class ConstitutionalLayer:
    """
    One constitutional layer: an id and a list of rules.

    The engine reads only ``layer_id`` and ``rules``. Every layer applies to
    every request, and layers are evaluated in the order the loader returns
    them (DynamoDB table-scan order). The first violated rule in the first
    layer that has one produces the DENY, so the order changes which rule the
    finding names, never whether a request is denied.

    ``layer_type``, ``applies_to`` and ``parent_layer_id`` are descriptive:
    they are loaded and shown in the Governance UI, but the engine neither
    orders layers by type nor limits a layer to the agents or domains in
    ``applies_to``, and it does not follow ``parent_layer_id``. Seed data sets
    them, so the write path does not refuse them.
    """

    layer_id: str
    layer_type: Literal["global", "domain", "pairwise"]   # descriptive; no ordering
    applies_to: list = field(default_factory=list)    # descriptive; agent_ids or domain names, not enforced
    rules: list = field(default_factory=list)          # deterministic rule set
    parent_layer_id: str | None = None                 # descriptive; not followed


# --- Dispatch Request (governance engine input) ---


@dataclass
class DispatchRequest:
    """
    What the Arbiter is about to dispatch.
    The governance engine evaluates this before any SQS message is sent.
    """

    requesting_agent_id: str        # "arbiter" for initial dispatch
    target_agent_id: str
    action_type: str                # "invoke_agent" | "execute_tool" | "create_agent"
    domain: str
    workflow_id: str
    agent_use_id: str
    context: dict = field(default_factory=dict)
    agent_input: dict = field(default_factory=dict)


# --- Governance Finding (legibility record) ---


@dataclass
class GovernanceFinding:
    """
    The legibility record produced by every governance evaluation.
    Produced at evaluation time, not reconstructed after.
    Satisfies Article 10: attributable, traceable, interpretable.
    """

    workflow_id: str
    decision: ArbitrationDecision
    requesting_agent: str
    target_agent: str
    reason: str
    finding_id: str = field(default_factory=lambda: str(uuid.uuid4()))
    timestamp: float = field(default_factory=time.time)
    scope_evaluated: str | None = None           # unit_id
    contract_evaluated: str | None = None        # contract_id
    escalation_target: str | None = None
    residual_authority_denial: bool = False
    trace_id: str | None = None                  # active X-Ray trace id, stamped
                                                   # best-effort at write time (see
                                                   # supervisor/index.py governed_
                                                   # process_agent_call); None when
                                                   # no trace context was active.
    run_id: str | None = None                     # server-minted correlation id
                                                   # (Pass 1, decision f1cbd5ef),
                                                   # read from orchestration['runId']
                                                   # and stamped best-effort at write
                                                   # time, same try/except discipline
                                                   # as trace_id above; None when the
                                                   # orchestration carries no runId.
    eval_run_id: str | None = None                # CIT-102 Pass B: eval-run
                                                   # correlation id, serialized as
                                                   # camelCase `evalRunId` (ledger.py)
                                                   # ONLY when present. Read from the
                                                   # dispatch detail's `evalRunId` key
                                                   # (frozen contract, Pass A) and
                                                   # stamped pre-write on every finding
                                                   # produced during that dispatch —
                                                   # same additive, best-effort, never-
                                                   # gates-decision discipline as
                                                   # trace_id/run_id above. None when
                                                   # the dispatch carries no evalRunId
                                                   # (the overwhelming majority of
                                                   # non-eval dispatches).
    org_id: str | None = None                     # Governance ledger SLICE 2
                                                   # (decision 7b3f4fe2 supplies the
                                                   # read-side filter this stamps the
                                                   # value for). Serialized as
                                                   # camelCase `orgId` (ledger.py)
                                                   # ONLY when present — same
                                                   # additive, best-effort, never-
                                                   # gates-decision discipline as
                                                   # trace_id/run_id/eval_run_id
                                                   # above. Sources vary by write
                                                   # site (worker-tool-call path:
                                                   # server-resolved from the
                                                   # EXECUTIONS_TABLE row via
                                                   # _resolve_execution_org_id;
                                                   # tool-breaker transitions: the
                                                   # same CITADEL_ORG_ID env
                                                   # threaded to the subprocess).
                                                   # None when no tenant context
                                                   # exists at the write site (a
                                                   # platform-internal finding) —
                                                   # such findings are admin-only
                                                   # by construction (decision
                                                   # 2dd461f6's legacy-row ruling),
                                                   # NEVER defaulted to a
                                                   # placeholder org.

    @classmethod
    def create(
        cls,
        workflow_id: str,
        decision: ArbitrationDecision,
        requesting_agent: str,
        target_agent: str,
        reason: str,
        **kwargs,
    ) -> "GovernanceFinding":
        """Factory that stamps a fresh UUID and current timestamp on the finding."""
        return cls(
            workflow_id=workflow_id,
            decision=decision,
            requesting_agent=requesting_agent,
            target_agent=target_agent,
            reason=reason,
            finding_id=str(uuid.uuid4()),
            timestamp=time.time(),
            **kwargs,
        )


# --- Case Law Entry ---


@dataclass
class CaseLawEntry:
    """
    Encoded resolution from a prior human-adjudicated escalation.
    Once encoded, handled deterministically without re-escalation.

    US-ARB-013: ``encoded_at`` accepts both float (legacy unix-timestamp
    rows already in older test fixtures) and str (ISO-8601 strings written
    by the case-law admin CLI to match the CDK ``CaseLawTable`` schema
    where ``createdAt`` is a string attribute). Downstream consumers must
    not reason about ordering by ``encoded_at`` — ``precedence`` is the
    deterministic ordering key.

    ``revoked`` is the soft-delete flag written by the admin CLI
    (``revoke`` subcommand). The hierarchy loader drops revoked rows at
    load time so they never reach the engine.
    """

    case_id: str
    pattern: dict                   # conditions that identify this conflict class
    resolution: ArbitrationDecision
    encoded_at: str | float
    encoded_by: str                 # human identifier or "auto-promoted"
    scope_of_applicability: dict = field(default_factory=dict)
    precedence: int = 0             # higher = evaluated first
    revoked: bool = False           # US-ARB-013: soft-delete flag (filtered at load)
