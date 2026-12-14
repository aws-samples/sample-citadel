"""Enforcement mode of the step runner's authority gate (CIT-817).

The step runner evaluates the authority graph (case law, authority units,
composition contracts, constitutional layers) for each workflow node it
dispatches, as the supervisor does in ``governed_process_agent_call``. The gate
does not follow the shared governance mode, ``/citadel/governance/enforce/{env}``:
that mode is already ``strict`` in dev, so a gate that followed it would refuse
the first workflow node whose agent no authority unit covers, before anyone had
seen what it would refuse. It has its own staged mode parameter, the way the
release gate does (CIT-734, ``release_gate_mode.py``):

    /citadel/governance/dispatch-authority/{env}

seeded ``shadow`` outside production and ``strict`` in production
(``backend/lib/dispatch-authority-mode.ts``, hosted by ``GovernanceStack``), and
flipped by an operator with ``aws ssm put-parameter --overwrite``. The step
runner learns the parameter name from ``DISPATCH_AUTHORITY_MODE_PARAMETER``.

The reader is the release gate's: the same allowed values, the same 300 s cache
and 30 s failure retry, the same last-known-good rule, an unreadable or unset
parameter reads ``strict``, and the effective mode is the stricter of the
parameter and the dispatching organisation's ``enforcementMode`` override.
"""

from __future__ import annotations

from . import release_gate_mode

# The environment variable that names the parameter.
PARAMETER_ENV_VAR = "DISPATCH_AUTHORITY_MODE_PARAMETER"


def resolve_dispatch_authority_mode(
    org_id: str | None = None, force_reload: bool = False
) -> str:
    """The mode the authority gate runs in for a dispatch by ``org_id``.

    The stricter of the dispatch-authority parameter and the organisation's
    override; see ``release_gate_mode.resolve_staged_mode``. Never raises.
    """
    return release_gate_mode.resolve_staged_mode(
        PARAMETER_ENV_VAR, org_id, force_reload=force_reload
    )
