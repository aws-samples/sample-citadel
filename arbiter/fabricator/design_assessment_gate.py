"""Fabricator design-assessment precondition (US-ARB-017).

Refuse fabrication when the target projectId has no completed
AgentDesignAssessment row (gov writes these rows). Composes
with US-ARB-010 quarantine: BOTH gates must pass before an agent is
fabricated — this gate runs FIRST, quarantine runs at store-time.

When projectId is present, the gate queries the assessments table and either
permits or raises DesignAssessmentMissingError.

When projectId is absent (CIT-681, CIT-714) the outcome depends on the
enforcement mode of the request's organisation:

* strict      refuse with ProjectIdRequiredError and write a ledger finding;
* shadow      write a would-block ledger finding and proceed;
* permissive  proceed, as before, with no finding.

An unreadable mode counts as strict, and a ledger write that fails refuses the
request in strict and in shadow (the ledger's fail-closed contract). The mode
is read only on this path, so a request with a Project id never touches it.
The intake path sends its Project id (its session id). Supervisor
fabrications carry none, so under strict they are refused.

Grandfathering bypass: when grandfathered=True and the request carries a
Project id, the gate is skipped regardless of assessment status. A request
with no Project id gets the rules above whether or not grandfathered is set. The caller is responsible for
resolving grandfathering upstream (it's a TypeScript helper — see
backend/src/utils/is-grandfathered.ts). Fabricator does NOT compute
grandfathering locally.

Spec: arbiter-governance-engine/requirements.md ARB-017 enrichment
(QE-1 resolution + gov-track coordination).
Plan: US-ARB-017 Δ7. PR label: needs-arbiter-review per QT4-10.
"""

from __future__ import annotations

import logging
import os

import boto3

logger = logging.getLogger(__name__)

class DesignAssessmentMissingError(Exception):
    """Raised when fabrication is attempted for a projectId that has no
    completed AgentDesignAssessment row. HTTP 412 Precondition Failed
    semantics when surfaced through an HTTP resolver.
    """

# Enforcement modes the gate understands. Anything else counts as strict.
_MODE_STRICT = 'strict'
_MODE_SHADOW = 'shadow'
_MODE_PERMISSIVE = 'permissive'
_KNOWN_MODES = frozenset({_MODE_STRICT, _MODE_SHADOW, _MODE_PERMISSIVE})

# Ledger finding reasons for a request that carries no Project id. The shadow
# form follows the approval-policy gate's ``would_<action>:`` convention.
REASON_PROJECT_ID_MISSING = 'fabrication_project_id_missing'
REASON_PROJECT_ID_MISSING_SHADOW = f'would_deny:{REASON_PROJECT_ID_MISSING}'


class ProjectIdRequiredError(DesignAssessmentMissingError):
    """Raised when a fabrication request carries no Project id and the
    enforcement mode (strict, or shadow with a failed ledger write) refuses it.

    A subclass of DesignAssessmentMissingError, so a caller that handles the
    missing-assessment refusal handles this one too.
    """


_dynamodb = None

def _get_table():
    global _dynamodb
    # Check env var FIRST so env-unset is a pure no-op with zero AWS
    # calls (QB-013-1). Constructing boto3.resource('dynamodb') triggers
    # credential resolution, which fails in credential-less test envs.
    table_name = os.environ.get('AGENT_DESIGN_ASSESSMENTS_TABLE')
    if not table_name:
        return None # env unset; caller decides fallback behaviour
    if _dynamodb is None:
        _dynamodb = boto3.resource('dynamodb')
    return _dynamodb.Table(table_name)

def __reset_clients_for_test():
    """Reset cached boto3 clients. Test-only helper (QB-013-1)."""
    global _dynamodb
    _dynamodb = None

def _resolve_enforcement_mode(org_id: str | None) -> str:
    """The organisation's enforcement mode (stricter of deployment and org).

    Lazy import: ``governance`` is on the shared layer, and nothing here may
    load it for a request that carries a Project id.
    """
    from governance.hierarchy import resolve_enforcement_mode_for_org

    return resolve_enforcement_mode_for_org(org_id)


def _write_ledger_finding(finding) -> None:
    """Write one governance finding. Raises ``LedgerWriteError`` on failure."""
    from governance.ledger import write_finding

    write_finding(finding)


def _mode_for(org_id: str | None) -> str:
    """The mode to apply: an unreadable or unknown mode counts as strict."""
    try:
        mode = _resolve_enforcement_mode(org_id)
    except Exception:  # noqa: BLE001 - any failure to read the mode is strict
        logger.warning(
            'design-assessment gate: enforcement mode unreadable; using strict',
            exc_info=True,
        )
        return _MODE_STRICT
    if isinstance(mode, str) and mode in _KNOWN_MODES:
        return mode
    logger.warning('design-assessment gate: unknown enforcement mode; using strict')
    return _MODE_STRICT


def _check_project_id_present(
    *,
    org_id: str | None,
    workflow_id: str | None,
    agent_name: str | None,
) -> None:
    """Apply the missing-Project-id rule (see the module docstring)."""
    mode = _mode_for(org_id)
    if mode == _MODE_PERMISSIVE:
        logger.debug('design-assessment gate: no project_id; permissive, proceeding')
        return

    enforcing = mode == _MODE_STRICT
    reason = REASON_PROJECT_ID_MISSING if enforcing else REASON_PROJECT_ID_MISSING_SHADOW
    try:
        from governance.models import ArbitrationDecision, GovernanceFinding

        _write_ledger_finding(
            GovernanceFinding.create(
                workflow_id=workflow_id or 'unknown',
                decision=ArbitrationDecision.DENY,
                requesting_agent='fabricator',
                target_agent=agent_name or 'unknown',
                reason=reason,
                org_id=org_id or None,
            )
        )
    except Exception as exc:  # noqa: BLE001 - no finding means no decision (fail closed)
        logger.error(
            'design-assessment gate: ledger finding could not be written; refusing',
            exc_info=True,
        )
        raise ProjectIdRequiredError(
            'Fabrication refused: the request carries no Project id (enforcement '
            f'mode: {mode}) and the governance ledger finding for it could not be '
            'written.'
        ) from exc

    if enforcing:
        raise ProjectIdRequiredError(
            'Fabrication refused: the request carries no Project id and the '
            'enforcement mode is strict. A fabrication request needs a Project '
            'id so that its design assessment can be checked.'
        )
    logger.warning(
        'design-assessment gate: request carries no Project id; would be refused '
        'under strict (recorded in the governance ledger); proceeding'
    )


def check_design_assessment(
    project_id: str | None,
    *,
    grandfathered: bool = False,
    org_id: str | None = None,
    workflow_id: str | None = None,
    agent_name: str | None = None,
) -> None:
    """Precondition check. Returns None on pass; raises on fail.

    No-op cases (returns None silently):
      - grandfathered is True and a project_id is present (upstream resolved
        the bypass). grandfathered is ignored when project_id is missing.
      - project_id is None or empty string AND the organisation's enforcement
        mode is permissive (shadow also proceeds, after recording a
        would-block ledger finding)
      - AGENT_DESIGN_ASSESSMENTS_TABLE env var is unset (table not
        provisioned; degraded-mode fallback) and a project_id is present

    Fail cases:
      - project_id is None or empty (grandfathered or not) AND the mode is
        strict (or unreadable): raises ProjectIdRequiredError after writing a
        ledger finding. A ledger write that fails also raises it, in shadow.
      - project_id is present AND not grandfathered AND the DDB row is
        missing OR row.completedAt is falsy: raises
        DesignAssessmentMissingError.

    ``org_id``, ``workflow_id`` and ``agent_name`` identify the request on the
    ledger finding and select the organisation's mode; they are not read when
    a project_id is present.
    """
    if not project_id:
        # grandfathered is not read here: it cannot stand in for a Project id.
        # It lets a request that has a Project id skip the assessment check.
        _check_project_id_present(
            org_id=org_id, workflow_id=workflow_id, agent_name=agent_name
        )
        return
    if grandfathered:
        # project_id omitted: event-derived, taint-conflated as secret. The
        # bypass decision is the operational signal.
        logger.info('design-assessment gate: bypassed (grandfathered)')
        return

    table = _get_table()
    if table is None:
        logger.warning(
            'design-assessment gate: AGENT_DESIGN_ASSESSMENTS_TABLE unset; '
            'skipping gate (project_id omitted from log)'
        )
        return

    response = table.get_item(Key={'projectId': project_id})
    item = response.get('Item')
    if not item:
        raise DesignAssessmentMissingError(
            f'No AgentDesignAssessment row found for projectId={project_id!r}. '
            f'Fabrication requires a completed design assessment (gov).'
        )
    if not item.get('completedAt'):
        raise DesignAssessmentMissingError(
            f'AgentDesignAssessment for projectId={project_id!r} exists but is '
            f'not marked completed. Fabrication requires completedAt to be set.'
        )
    # project_id and DDB item fields omitted: may carry taint from secret-
    # bearing upstream inputs. The pass decision is the useful signal.
    logger.info('design-assessment gate: passed')
