"""Post-fabrication tools — status polling, activation, app, blueprint, import.

Implements the consent-gated, resumable 4-step flow that follows fabrication:
activate agents -> create app -> generate blueprint -> import workflow. Each
tool maps to exactly one governed intake* AppSync mutation (server-side org
derivation), is idempotent via the ``intake:postfab`` marker in
SESSION_MEMORY_TABLE, and NEVER auto-advances: every return carries the
consent question for the next gate, verbatim from the approved copy.

Copy rules baked in (UX review, task 11e23706):
- pull-only framing — never promise unprompted follow-up;
- no raw enums, error text, or record ids in user-facing strings;
- every completion says where to see it; every failure says what changed
  (nothing), one plain reason, one recommended next action;
- action labels are verb-first and emoji-free; "Not now" defers, "Stop here"
  ends.
"""
import json
import logging
import os
import re
import uuid
from datetime import datetime, timezone

import boto3
from boto3.dynamodb.conditions import Key
from strands.tools import tool

from region import deployment_region
from tools import appsync_client
from tools.appsync_client import AppSyncError
from tools.fabricate import PLAN_KEY, SECTION_KEY, _get_existing_agents, _is_stale_active, _llm
from tools.fence import fence_untrusted
from tools.kb import s3_get
from tools.plan_doc import refresh_plan_document
from tools.state import get_postfab_marker, set_postfab_marker, _internal_update_progress
from tools.registry_name import sanitize_registry_name
import request_context

from tools.consent import (
    require_consent, consume_consent, ConsentRequired, releases_unconsumed_consent,
)

logger = logging.getLogger(__name__)

AWS_REGION = deployment_region()
FABRICATION_JOBS_TABLE = os.environ.get("FABRICATION_JOBS_TABLE", "")
PROJECTS_TABLE = os.environ.get("PROJECTS_TABLE", "")
CONVERSATIONS_TABLE = os.environ.get("CONVERSATIONS_TABLE", "")
REGISTRY_ID = os.environ.get("REGISTRY_ID", "")

dynamodb = boto3.resource("dynamodb", region_name=AWS_REGION)

# Lazy registry client — built on first use so module import stays cheap.
_registry_client = None


def _get_registry_client():
    """Lazy boto3 client for agent-registry-control Registry APIs.

    Uses ``agent-registry-control`` (not ``bedrock-agentcore-control``) to
    match arbiter/fabricator/index.py — the live service accepts the
    ``filters``-based ListRegistryRecords shape exposed by this newer SDK
    model and rejects the ``name`` query-string parameter from the older
    ``bedrock-agentcore-control`` model.
    """
    global _registry_client
    if _registry_client is None:
        _registry_client = boto3.client(
            "agent-registry-control", region_name=AWS_REGION,
        )
    return _registry_client


def _reset_registry_client_for_test() -> None:
    """Test-only hook — forces the next call to rebuild the cached client."""
    global _registry_client
    _registry_client = None

# Plain-language translations for fabrication job statuses — raw enums must
# never reach the conversation.
_STATUS_PLAIN = {
    "PENDING": "waiting to start",
    "PROCESSING": "being built",
    "COMPLETED": "built",
    "FAILED": "didn't finish",
}
_TERMINAL = ("COMPLETED", "FAILED")

# Registry-approval-aware completions. The fabricator writes
# registryApprovalStatus='pending_approval' onto the job row when the
# AgentCore Registry's SubmitRegistryRecordForApproval returns
# PENDING_APPROVAL (manual-review mode). Absent or any other value means
# the record was auto-approved.
#
# LIVE STATUS RESOLUTION (fix/intake-build-status-from-registry):
# The job row's registryApprovalStatus is a WRITE-ONCE snapshot taken at
# fabrication time. After a human approves (or rejects) the record on the
# Approvals page, the snapshot is stale. For COMPLETED jobs we now resolve
# the agent's registry record by name and derive state from the LIVE status.
# The job row value is only used as a fallback when the registry is
# unreachable or REGISTRY_ID is unset.
_APPROVAL_PLAIN = {
    "pending_approval": "built, awaiting approval on the Approvals page",
    "approved": "built and approved",
}

# Registry status -> human-readable state for COMPLETED jobs.
_REGISTRY_STATUS_PLAIN: dict[str, str] = {
    "DRAFT": "built, not yet submitted for approval",
    "PENDING_APPROVAL": "awaiting approval on the Approvals page",
    "APPROVED": "built and approved",
    "REJECTED": "built, but the approval was rejected",
    "DEPRECATED": "built, but has been deprecated",
}

# Max number of COMPLETED agents to resolve via registry reads per
# check_fabrication_status call — keeps latency bounded.
_MAX_REGISTRY_LOOKUPS = 5


def _resolve_registry_status(
    agent_name: str,
    org_id: str,
    registry_record_id: str | None = None,
    registry_name: str | None = None,
) -> str | None:
    """Look up the LIVE registry status for a single agent.

    Resolution order (most-to-least precise):
      1. ``registry_record_id`` — one GetRegistryRecord call, exact.
      2. ``registry_name`` — the sanitised record name written by the
         fabricator; ListRegistryRecords with the ``name`` filter.
      3. Sanitise the display ``agent_name`` with the SAME function the
         fabricator uses (``sanitize_registry_name``, imported from
         ``tools.registry_name`` — the Python twin of the backend
         sanitiser) and list with filters.

    Never passes the raw display name to the ``name`` filter — that is the
    bug this fix addresses (the API rejects names with spaces/special
    characters with ValidationException).

    Returns the raw registry status string (e.g. 'APPROVED',
    'PENDING_APPROVAL', 'DRAFT') or None when the record cannot be found
    or the lookup fails. Sequential and bounded — called at most
    _MAX_REGISTRY_LOOKUPS times per status check.
    """
    if not REGISTRY_ID:
        return None
    try:
        client = _get_registry_client()

        # Path 1: exact record id — one call, no filter ambiguity.
        if registry_record_id:
            try:
                resp = client.get_registry_record(
                    registryId=REGISTRY_ID,
                    recordId=registry_record_id,
                )
                if isinstance(resp, dict) and resp.get("status"):
                    return resp["status"]
            except Exception as e:
                logger.warning(
                    "registry_status_lookup_by_id_failed record_id=%s "
                    "error_type=%s: %s — falling through to name lookup",
                    registry_record_id, type(e).__name__, e,
                )

        # Path 2/3: list by name — prefer the stamped registry_name, else
        # sanitise the display name with the SAME function the fabricator
        # uses to create record names.  The fabricator's LLM produces
        # lowercase names (e.g. 'arbiter-agent'), and the registry name
        # filter is case-sensitive, so the sanitised fallback is also
        # lowercased to match the convention.
        lookup_name = registry_name or sanitize_registry_name(agent_name).lower()
        if not lookup_name:
            return None

        response = client.list_registry_records(
            registryId=REGISTRY_ID,
            filters=[
                {"name": "recordType", "values": ["CUSTOM"]},
                {"name": "name", "values": [lookup_name]},
            ],
            maxResults=10,
        )
        if not isinstance(response, dict):
            return None
        for summary in response.get("registryRecords", []):
            if not isinstance(summary, dict):
                continue
            if summary.get("name") == lookup_name:
                return summary.get("status")
        return None
    except Exception as e:
        # Log at ERROR (not warning) so CloudWatch metric filters can alert
        # on registry-client unavailability — the fallback path must never
        # silently default to 'approved'.
        logger.error(
            "registry_status_lookup_failed agent=%s error_type=%s: %s "
            "(approval status will show 'could not be confirmed')",
            agent_name, type(e).__name__, e,
        )
        return None


def _resolve_live_statuses(
    items: list[dict],
) -> dict[str, str | None]:
    """Resolve live registry statuses for COMPLETED job rows.

    Returns a dict mapping agentName -> registry status string (or None
    on miss). Only the first _MAX_REGISTRY_LOOKUPS COMPLETED agents are
    resolved; the rest get None (fall back to job row snapshot).
    Reads are sequential to stay within SDK rate limits.

    Resolution priority per item (see ``_resolve_registry_status``):
      1. ``registryRecordId`` → GetRegistryRecord (one call, exact).
      2. ``registryName`` → ListRegistryRecords by sanitised name.
      3. Sanitise the display ``agentName`` with ``sanitize_registry_name``
         (same function the fabricator uses) → ListRegistryRecords.
    Never passes the raw display name to the ``name`` filter.
    """
    result: dict[str, str | None] = {}
    # Derive org_id from the current session for org-scoped lookups.
    org_id = ""
    try:
        org_id = request_context.current_session().org_id
    except (RuntimeError, AttributeError):
        pass
    lookups = 0
    for item in items:
        name = item.get("agentName") or item.get("agentUseId")
        if not name:
            continue
        if item.get("status") != "COMPLETED":
            continue
        if lookups >= _MAX_REGISTRY_LOOKUPS:
            result[name] = None
            continue
        lookups += 1
        result[name] = _resolve_registry_status(
            name,
            org_id,
            registry_record_id=item.get("registryRecordId"),
            registry_name=item.get("registryName"),
        )
    return result


def _plain_state(item: dict, live_status: str | None = None) -> str:
    """Human-readable state for a single job row, live-registry-aware.

    When ``live_status`` is provided (from a registry lookup), it takes
    precedence over the job row's write-once ``registryApprovalStatus``.
    Falls back to the snapshot when the registry is unreachable.
    """
    status = item.get("status")
    if status == "COMPLETED":
        if live_status is not None:
            return _REGISTRY_STATUS_PLAIN.get(
                live_status,
                f"built (registry status: {live_status.lower()})",
            )
        # Fallback to job row snapshot.
        approval = item.get("registryApprovalStatus")
        if approval == "pending_approval":
            return _APPROVAL_PLAIN["pending_approval"]
        if approval == "approved":
            return _APPROVAL_PLAIN["approved"]
        # Unknown or absent approval status — never default to "approved".
        return "built; approval status could not be confirmed"
    return _STATUS_PLAIN.get(status, "in an unknown state")


def _is_pending_approval(
    item: dict, live_status: str | None = None,
) -> bool:
    """True when a COMPLETED job still needs registry approval.

    Checks the LIVE registry status first; falls back to the job row
    snapshot when the registry is unreachable.
    """
    if item.get("status") != "COMPLETED":
        return False
    if live_status is not None:
        return live_status == "PENDING_APPROVAL"
    return item.get("registryApprovalStatus") == "pending_approval"


def _is_draft(item: dict, live_status: str | None = None) -> bool:
    """True when a COMPLETED job's registry record is still in DRAFT."""
    if item.get("status") != "COMPLETED":
        return False
    if live_status is not None:
        return live_status == "DRAFT"
    return False


_STAGE_ORDER = [
    "fabrication_pending", "built", "activated", "app_created",
    "blueprint_created", "workflow_imported", "done",
]

# Build-segment milestone map (project header progress.implementation):
# fabrication confirm = 10, fabrication in-flight scales 10-60 (fabricator
# events), then each post-fabrication stage lands a fixed value; the backend
# publish handler finishes the segment at 100 when the app is published.
_STAGE_PROGRESS = {
    "activated": 70,
    "app_created": 80,
    "blueprint_created": 85,
    "workflow_imported": 90,
}


def _record_stage_progress(session_id: str, stage: str, summary: str) -> None:
    """Best-effort Build-segment milestone — never fails the calling tool.

    Routes through ``_internal_update_progress`` so all three sinks stay
    consistent: session intake state (baked into the agent prompt), the UI
    progress event, and the project record (whose write is monotonic, so an
    idempotent re-run or out-of-order call can never regress the segment).

    Also refreshes the living fabrication-plan document — every artifact
    stage (activated/app_created/blueprint_created/workflow_imported) funnels
    through here, so the plan's status table and Delivered Artifacts section
    stay current. Best-effort as well: a refresh failure never breaks the
    calling tool.
    """
    pct = _STAGE_PROGRESS.get(stage)
    if pct is None:
        return
    try:
        _internal_update_progress(session_id, "implementation", pct, summary)
    except Exception as e:  # noqa: BLE001 — milestone telemetry must never break the flow
        logger.warning(
            "stage progress update failed session=%s stage=%s: %s",
            session_id, stage, e,
        )
    try:
        refresh_plan_document(session_id)
    except Exception as e:  # noqa: BLE001 — plan doc is a projection, never blocks
        logger.warning(
            "plan document refresh failed session=%s stage=%s: %s",
            session_id, stage, e,
        )

# --- GraphQL documents (selection sets per the phase-1 schema) ---------------

_ACTIVATE_MUTATION = """mutation IntakeActivate($sessionId: ID!) {
  intakeActivateProjectAgents(sessionId: $sessionId) {
    activated failed alreadyActive submitted matchedBy throttled
  }
}"""

_CREATE_APP_MUTATION = """mutation IntakeCreateApp($sessionId: ID!, $name: String!, $description: String) {
  intakeCreateApp(sessionId: $sessionId, name: $name, description: $description) {
    appId name status agentBindings { agentId }
  }
}"""

_CREATE_BLUEPRINT_MUTATION = """mutation IntakeCreateBlueprint($sessionId: ID!, $name: String!, $definition: AWSJSON!) {
  intakeCreateBlueprint(sessionId: $sessionId, name: $name, definition: $definition) {
    ok blueprintId status nodeCount missing errors
  }
}"""

_IMPORT_MUTATION = """mutation IntakeImport($sessionId: ID!, $blueprintId: ID!, $appId: ID!, $name: String) {
  intakeImportBlueprintToApp(sessionId: $sessionId, blueprintId: $blueprintId, appId: $appId, name: $name) {
    workflowId name status
  }
}"""

# --- shared helpers -----------------------------------------------------------


def _stage_rank(stage) -> int:
    return _STAGE_ORDER.index(stage) if stage in _STAGE_ORDER else -1


def _result(ok: bool, status: str, summary: str, consent_question: str,
            actions: list[dict], **extra) -> str:
    payload = {
        "ok": ok,
        "status": status,
        "summary": summary,
        "consent_question": consent_question,
        "actions": actions,
    }
    payload.update(extra)
    return json.dumps(payload)


def _action(label: str, value: str) -> dict:
    return {"label": label, "value": value}


def _join_names(names: list[str]) -> str:
    quoted = [f"'{n}'" for n in names]
    if len(quoted) <= 1:
        return quoted[0] if quoted else ""
    return ", ".join(quoted[:-1]) + " and " + quoted[-1]


def _stalled_sentence(stale: list[str]) -> str:
    """Distinct plain-language copy for orphaned (stalled) builds — never the
    'being built' phrasing, so a dead job is never presented as live."""
    verb = "has" if len(stale) == 1 else "have"
    return (f"{_join_names(stale)} {verb} stalled — no progress for a while — "
            "and can be retried.")


def _retry_gate_action(retryable: list[str]) -> dict:
    """Verb-first retry action for failed/stalled agents (visible labels
    only, never raw statuses)."""
    if len(retryable) == 1:
        return _action(f"Retry '{retryable[0]}'", f"Retry the agent {retryable[0]}")
    return _action("Retry the agents that didn't finish",
                   "Retry the agents that didn't finish")


def _error_return(session_id: str, err: AppSyncError, step: str) -> str:
    """Approved any-error copy: plain reason, nothing-changed reassurance,
    Try again / Stop here (no misleading Skip on a strictly sequential flow)."""
    logger.warning(
        "postfab step failed step=%s session=%s type=%s retryable=%s",
        step, session_id, err.error_type, err.retryable,
    )
    summary = (
        f"That didn't go through — I hit a problem while {step}. "
        "Nothing has been changed."
    )
    return _result(
        False, "error", summary,
        "Want to try again?",
        [_action("Try again", "Yes, try again"), _action("Stop here", "Stop here")],
        retryable=bool(err.retryable),
    )


def _consent_refusal(action: str, consent_question: str, actions: list[dict]) -> str:
    """Returned when a privileged tool is called without a valid consent
    record. The model must ask the user via the UI confirmation button."""
    return _result(
        False, "consent_required",
        "I need your confirmation before I can do that. "
        "Please use the button above to confirm.",
        consent_question, actions,
        consent_action=action,
    )


def _find_linked_project_id(session_id: str) -> str | None:
    """Paginated conversations lookup: the table is keyed PK=projectId/
    SK=timestamp with no GSI on ``id``, so a filtered Scan is the only
    correct read — and Scan's ``Limit`` caps items EVALUATED (pre-filter),
    so a single page routinely misses the row once the table grows. Follow
    LastEvaluatedKey until the linked row is found."""
    table = dynamodb.Table(CONVERSATIONS_TABLE)
    scan_kwargs = dict(
        FilterExpression="#cid = :cid",
        ExpressionAttributeNames={"#cid": "id"},
        ExpressionAttributeValues={":cid": session_id},
        ProjectionExpression="projectId",
    )
    while True:
        resp = table.scan(**scan_kwargs)
        for item in resp.get("Items", []):
            if item.get("projectId"):
                return item["projectId"]
        last_key = resp.get("LastEvaluatedKey")
        if not last_key:
            return None
        scan_kwargs["ExclusiveStartKey"] = last_key


def _derive_project_context(session_id: str) -> tuple[str, str | None]:
    """session -> conversations.projectId (fallback session_id) -> projects.name."""
    project_id = session_id
    project_name = None
    try:
        if CONVERSATIONS_TABLE:
            linked = _find_linked_project_id(session_id)
            if linked:
                project_id = linked
    except Exception as e:
        logger.warning("conversation lookup failed session=%s: %s", session_id, e)
    try:
        if PROJECTS_TABLE:
            item = dynamodb.Table(PROJECTS_TABLE).get_item(Key={"id": project_id}).get("Item")
            if item and isinstance(item.get("name"), str) and item["name"].strip():
                project_name = item["name"].strip()
    except Exception as e:
        logger.warning("project lookup failed session=%s: %s", session_id, e)
    return project_id, project_name


def _propose_app_name(session_id: str) -> str:
    """Fallback chain: projects.name -> dated intake name -> short session tag.

    The result is pre-sanitized to the registry-safe form (the backend
    applies the same rules at creation) so the consent gate shows exactly
    the name that will be created — never a name the registry would reject.
    """
    _, project_name = _derive_project_context(session_id)
    if project_name:
        raw = project_name
    else:
        try:
            raw = f"Intake Request {datetime.now(timezone.utc).strftime('%Y-%m-%d')}"
        except Exception as e:  # noqa: BLE001 — naming must never block the flow
            logger.warning("date-based app name failed session=%s: %s", session_id, e)
            raw = f"Intake {session_id[:8]}"
    return sanitize_registry_name(raw)


def _app_gate(session_id: str, marker: dict) -> tuple[str, list[dict]]:
    proposed = marker.get("appName") or _propose_app_name(session_id)
    return (
        f"Shall I create a new app named '{proposed}' to bring them together?",
        [
            _action(f"Create '{proposed}'", f"Yes, create the app named {proposed}"),
            _action("Choose a different name", "I'd like a different name"),
            _action("Not now", "Not now"),
        ],
    )


def _blueprint_gate() -> tuple[str, list[dict]]:
    return (
        "Next, I can capture the process we designed as a reusable blueprint. "
        "Want me to generate it?",
        [_action("Generate blueprint", "Yes, generate the blueprint"),
         _action("Not now", "Not now")],
    )


def _import_gate(app_name: str) -> tuple[str, list[dict]]:
    return (
        f"Want me to add it to '{app_name}' as a workflow?",
        [
            _action(f"Add it to '{app_name}'", "Yes, add the blueprint to the app"),
            _action("Show me the steps first", "Show me the steps first"),
            _action("Not now", "Not now"),
        ],
    )


def _publish_next_steps(app_name: str) -> list[str]:
    """Ordered plain-language path from the draft workflow to a published app.

    Mirrors the real click-path: publish the workflow (enables Run), then
    Activate the app (the app-level Publish button stays hidden until then),
    then Publish -> Confirm Publish, which shows the endpoint URL and API key
    exactly once, after which the API Dashboard appears.
    """
    return [
        f"Open '{app_name}' from your Apps list and go to its Workflows tab.",
        "Publish the workflow from its card, or open it and use Publish on "
        "the canvas — publishing the workflow is what enables Run.",
        f"Back in the app header, select Activate — the app-level Publish "
        f"button only appears once '{app_name}' is activated.",
        "Select Publish, then Confirm Publish. You'll get the endpoint URL "
        "and an API key — the API key is shown only once, so copy it right "
        "away.",
        "After publishing, an API Dashboard appears in the app so you can "
        "watch requests, latency, and errors.",
    ]


def _final_gate(app_name: str) -> tuple[str, list[dict]]:
    return (
        f"Would you like to open '{app_name}' to review it?",
        [
            _action(f"Open '{app_name}'", f"Open {app_name}"),
            _action("Show me how to publish",
                    "Show me the steps to publish the workflow and the app"),
            _action("Done for now", "Done for now"),
        ],
    )


def _next_gate(session_id: str, marker: dict) -> tuple[str, list[dict]]:
    """Consent question + actions for the NEXT step given the marker stage."""
    stage = marker.get("stage")
    rank = _stage_rank(stage)
    app_name = marker.get("appName") or "your new app"
    if rank >= _stage_rank("workflow_imported"):
        return _final_gate(app_name)
    if rank >= _stage_rank("blueprint_created"):
        return _import_gate(app_name)
    if rank >= _stage_rank("app_created"):
        return _blueprint_gate()
    if rank >= _stage_rank("activated"):
        return _app_gate(session_id, marker)
    return (
        "Want me to activate them so they're ready to use?",
        [_action("Activate the agents", "Yes, activate the agents"),
         _action("Not now", "Not now")],
    )


# --- tool 1: check_fabrication_status -----------------------------------------


@tool
def check_fabrication_status() -> str:
    """Check how the queued agent builds are going for this session.

    Call this at the START of every turn while a fabrication is in flight
    (you cannot receive push notifications). Read-only; safe to repeat.

    Returns:
        JSON with aggregate counts, per-agent states in plain language, a
        conversational summary, and the consent question for the next step.
    """
    session_id = request_context.current_session_id()
    marker = get_postfab_marker(session_id)
    current_stage = marker.get("stage")

    if not FABRICATION_JOBS_TABLE:
        return _result(
            False, "unavailable",
            "I can't check the build status automatically right now.",
            "Do you know if the agents have finished building? We can also just try again in a bit.",
            [_action("Try again", "Check the build status again"),
             _action("Stop here", "Stop here")],
        )

    items: list[dict] = []
    try:
        kwargs = {"KeyConditionExpression": Key("orchestrationId").eq(session_id)}
        while True:
            resp = dynamodb.Table(FABRICATION_JOBS_TABLE).query(**kwargs)
            items.extend(resp.get("Items", []))
            if not resp.get("LastEvaluatedKey"):
                break
            kwargs["ExclusiveStartKey"] = resp["LastEvaluatedKey"]
    except Exception as e:
        logger.warning("fabrication-jobs query failed session=%s: %s", session_id, e)
        return _result(
            False, "unavailable",
            "I can't check the build status automatically right now.",
            "Want me to try again in a moment?",
            [_action("Try again", "Check the build status again"),
             _action("Stop here", "Stop here")],
        )

    now = datetime.now(timezone.utc)
    total = len(items)

    def _name(i: dict) -> str:
        return i.get("agentName") or i.get("agentUseId")

    # Resolve LIVE registry statuses for COMPLETED agents (bounded, sequential).
    live_statuses = _resolve_live_statuses(items)

    def _live(i: dict) -> str | None:
        """Live registry status for this item, or None if not resolved."""
        return live_statuses.get(_name(i))

    succeeded = [_name(i) for i in items if i.get("status") == "COMPLETED"]
    failed = [_name(i) for i in items if i.get("status") == "FAILED"]
    pending_approval = [
        _name(i) for i in items if _is_pending_approval(i, _live(i))
    ]
    draft_agents = [
        _name(i) for i in items if _is_draft(i, _live(i))
    ]
    # Non-terminal rows split by updatedAt age: a stale row is orphaned — its
    # writer can never re-stamp it (see STALE_ACTIVE_SECONDS in
    # tools/fabricate.py for the derivation) — so it gates like a failure
    # instead of holding the whole session "in progress" until the row's TTL.
    stale: list[str] = []
    building: list[str] = []
    for i in items:
        if i.get("status") in _TERMINAL:
            continue
        (stale if _is_stale_active(i, now) else building).append(_name(i))
    stale_set = set(stale)
    agents = [
        {"name": _name(i),
         "state": "stalled"
         if i.get("status") not in _TERMINAL and _name(i) in stale_set
         else _plain_state(i, _live(i))}
        for i in items
    ]
    counts = {
        "built": len(succeeded),
        "failed": len(failed),
        "stalled": len(stale),
        "pending_approval": len(pending_approval),
        "being_built": sum(1 for i in items
                           if i.get("status") == "PROCESSING" and _name(i) not in stale_set),
        "waiting_to_start": sum(1 for i in items
                                if i.get("status") == "PENDING" and _name(i) not in stale_set),
    }
    all_terminal = total > 0 and not building
    all_succeeded = all_terminal and not failed and not stale
    any_failed = bool(failed) or bool(stale)

    if total == 0:
        status = "none"
    elif not all_terminal:
        status = "in_progress"
    elif all_succeeded:
        status = "complete"
    elif succeeded:
        status = "partial"
    else:
        status = "all_failed"

    extra = {
        "session_id": session_id, "total": total, "counts": counts,
        "agents": agents, "succeeded": succeeded, "failed": failed,
        "building": building, "stalled": stale, "all_terminal": all_terminal,
        "all_succeeded": all_succeeded, "any_failed": any_failed,
        "pending_approval": pending_approval,
        "draft_agents": draft_agents,
    }

    if status == "none":
        return _result(
            True, "none",
            "I don't see anything queued to build for this session yet.",
            "Want me to check again, or shall we review the fabrication plan together?",
            [_action("Check again", "Check the build status again"),
             _action("Review the plan", "Let's review the fabrication plan"),
             _action("Stop here", "Stop here")],
            **extra,
        )

    if status == "in_progress":
        if _stage_rank(current_stage) < _stage_rank("fabrication_pending"):
            set_postfab_marker(session_id, stage="fabrication_pending")
        detail = f", and {_join_names(building)} " + ("is" if len(building) == 1 else "are") + " in progress" if building else ""
        summary = f"Still building — {len(succeeded)} of {total} agents are done{detail}. "
        # Jobs are independent: failed or stalled agents are retryable right
        # now — never held hostage by a sibling that is still building.
        if failed:
            pronoun = "it" if len(failed) == 1 else "they"
            summary += (f"{_join_names(failed)} didn't finish — {pronoun} can "
                        "be retried while the rest keep building. ")
        if stale:
            summary += _stalled_sentence(stale) + " "
        summary += "Check back with me any time and I'll give you the latest."
        actions = [_action("Check again", "Check the build status again")]
        retryable = failed + stale
        if retryable:
            actions.append(_retry_gate_action(retryable))
        actions.append(_action("Not now", "Not now"))
        return _result(
            True, "in_progress", summary,
            "Want me to check again, or is there anything else while we wait?",
            actions,
            **extra,
        )

    # Terminal: advance fabrication_pending -> built, never regress a later stage.
    if status in ("complete", "partial") and _stage_rank(current_stage) <= _stage_rank("fabrication_pending"):
        set_postfab_marker(session_id, stage="built")
        # Built detected: flip the plan document's stale 'will be auto-
        # fabricated' rows to live statuses. Best-effort — never fails the
        # status check.
        try:
            refresh_plan_document(session_id)
        except Exception as e:  # noqa: BLE001 — plan doc is a projection, never blocks
            logger.warning(
                "plan document refresh failed session=%s stage=built: %s",
                session_id, e,
            )

    if status == "complete":
        if draft_agents:
            # DRAFT records will be submitted for approval automatically
            # when the user runs Activate agents — the activation mutation
            # calls submitForApproval on every DRAFT record.
            draft_summary = (
                f"All {total} agents built successfully. "
                f"{_join_names(draft_agents)} "
                + ("has" if len(draft_agents) == 1 else "have")
                + " not been submitted for approval yet — "
                + ("it" if len(draft_agents) == 1 else "they")
                + " will be submitted when you activate."
            )
            activate_count = total
            return _result(
                True, "complete",
                draft_summary,
                "Want me to activate them? That will submit the agents for approval.",
                [_action(f"Activate {activate_count} agents",
                         "Yes, activate the agents"),
                 _action("Not now", "Not now")],
                **extra,
            )
        if pending_approval:
            pa_summary = (
                f"All {total} agents built successfully. "
                f"{_join_names(pending_approval)} "
                + ("is" if len(pending_approval) == 1 else "are")
                + " awaiting approval — you can approve "
                + ("it" if len(pending_approval) == 1 else "them")
                + " on the Approvals page."
            )
            return _result(
                True, "complete",
                pa_summary,
                "Once approved, I can activate them. Check the Approvals page "
                "in the registry, then come back and check status again.",
                [_action("Check again", "Check the build status again"),
                 _action("Not now", "Not now")],
                **extra,
            )
        return _result(
            True, "complete",
            f"All {total} agents built successfully.",
            "Want me to activate them so they're ready to use?",
            [_action(f"Activate {total} agents", "Yes, activate the agents"),
             _action("Not now", "Not now")],
            **extra,
        )

    if status == "partial":
        bits = [f"{len(succeeded)} of {total} agents built successfully."]
        if failed:
            bits.append(
                f"{_join_names(failed)} didn't finish — I'll keep the details "
                "so we can come back to it."
            )
        if stale:
            bits.append(_stalled_sentence(stale))
        if draft_agents:
            bits.append(
                f"{_join_names(draft_agents)} "
                + ("has" if len(draft_agents) == 1 else "have")
                + " not been submitted for approval yet"
                + " — activation will submit "
                + ("it" if len(draft_agents) == 1 else "them")
                + "."
            )
        if pending_approval:
            bits.append(
                f"{_join_names(pending_approval)} "
                + ("is" if len(pending_approval) == 1 else "are")
                + " awaiting approval on the Approvals page."
            )
        # Activatable = completed agents that are NOT pending approval.
        # DRAFT agents ARE activatable — activation submits them for approval.
        not_activatable = set(pending_approval)
        activatable = [n for n in succeeded if n not in not_activatable]
        if not_activatable and not activatable:
            # All completed agents are pending/draft — can't activate yet.
            actions = [_action("Check again", "Check the build status again")]
        else:
            activate_count = len(activatable) if not_activatable else len(succeeded)
            actions = [_action(f"Activate {activate_count} agents",
                               "Yes, activate the agents that are ready")]
        retryable = failed + stale
        if retryable:
            actions.append(_retry_gate_action(retryable))
        if failed:
            actions.append(_action(f"Look at {_join_names(failed[:1])} first",
                                   "Let's look at the failed agent first"))
        actions.append(_action("Not now", "Not now"))
        activate_count = len(activatable) if not_activatable else len(succeeded)
        consent_q = (
            "Once approved, I can activate them. Check the Approvals page, "
            "then come back and check status again."
            if not_activatable and not activatable
            else f"Want me to activate the {activate_count} that are ready?"
        )
        return _result(
            True, "partial", " ".join(bits),
            consent_q,
            actions,
            **extra,
        )

    bits = ["None of the agents finished building this time. "
            "Nothing has been activated."]
    if stale:
        bits.append(_stalled_sentence(stale))
    actions = [_action("Review the plan", "Let's review the fabrication plan")]
    retryable = failed + stale
    if retryable:
        actions.append(_retry_gate_action(retryable))
    actions.append(_action("Stop here", "Stop here"))
    return _result(
        True, "all_failed", " ".join(bits),
        "Want to take another look at the fabrication plan together?",
        actions,
        **extra,
    )


# --- tool 2: activate_agents ---------------------------------------------------


@tool
@releases_unconsumed_consent
def activate_agents() -> str:
    """Activate the agents fabricated for this session (consent step 1 of 4).

    Only call this after the user has explicitly confirmed. Idempotent —
    re-running a completed activation is safe and reports what was done.

    Returns:
        JSON with itemized per-agent results, a conversational summary, and
        the consent question for the app-creation gate.
    """
    session_id = request_context.current_session_id()
    marker = get_postfab_marker(session_id)
    if _stage_rank(marker.get("stage")) >= _stage_rank("activated") and marker.get("activation"):
        activation = marker["activation"]
        done = len(activation.get("activated", [])) + len(activation.get("alreadyActive", []))
        question, actions = _next_gate(session_id, marker)
        return _result(
            True, "already_done",
            f"The agents are already activated — {done} are active and they'll show as Active in your agent list.",
            question, actions, activation=activation,
        )

    # Gate: refuse activation when any completed agent is still awaiting
    # registry approval.  The user must approve on the Approvals page first.
    if FABRICATION_JOBS_TABLE:
        try:
            pa_items: list[dict] = []
            kwargs = {"KeyConditionExpression": Key("orchestrationId").eq(session_id)}
            while True:
                resp = dynamodb.Table(FABRICATION_JOBS_TABLE).query(**kwargs)
                pa_items.extend(resp.get("Items", []))
                if not resp.get("LastEvaluatedKey"):
                    break
                kwargs["ExclusiveStartKey"] = resp["LastEvaluatedKey"]
            # Resolve live registry statuses for the gate check (bounded).
            gate_live = _resolve_live_statuses(pa_items)
            pa_names = [
                i.get("agentName") or i.get("agentUseId")
                for i in pa_items
                if _is_pending_approval(
                    i,
                    gate_live.get(
                        i.get("agentName") or i.get("agentUseId"),
                    ),
                )
            ]
            if pa_names:
                return _result(
                    False, "pending_approval",
                    f"{_join_names(pa_names)} "
                    + ("is" if len(pa_names) == 1 else "are")
                    + " built but still awaiting approval. "
                    "You can approve "
                    + ("it" if len(pa_names) == 1 else "them")
                    + " on the Approvals page in the registry, "
                    "then come back and I'll activate.",
                    "Check the Approvals page, then come back and check status again.",
                    [_action("Check build status", "Check the build status again"),
                     _action("Not now", "Not now")],
                )
        except Exception as e:  # noqa: BLE001 — best-effort gate, never blocks activation
            logger.warning(
                "pending_approval gate query failed session=%s: %s",
                session_id, e,
            )

    try:
        consent_handle = require_consent(session_id, "activate_agents")
    except ConsentRequired:
        return _consent_refusal(
            "activate_agents",
            "Want me to activate them so they're ready to use?",
            [_action("Activate the agents", "Yes, activate the agents"),
             _action("Not now", "Not now")],
        )

    try:
        data = appsync_client.execute(_ACTIVATE_MUTATION, {"sessionId": session_id}, session_id)
    except AppSyncError as err:
        # Map the zero-records ValidationError to a retryable user message.
        if "No agents found" in str(err):
            return _result(
                False, "no_agents_yet",
                "No agents found for this project yet; they may still be syncing.",
                "Try again in a minute.",
                [_action("Try again", "Yes, activate the agents"),
                 _action("Not now", "Not now")],
                retryable=True,
            )
        return _error_return(session_id, err, "activating the agents")

    # Consume consent AFTER the privileged mutation succeeds.
    consume_consent(consent_handle)

    outcome = data.get("intakeActivateProjectAgents") or {}
    activated = outcome.get("activated") or []
    failed = outcome.get("failed") or []
    already = outcome.get("alreadyActive") or []
    submitted = outcome.get("submitted") or []
    matched_by = outcome.get("matchedBy")
    activation = {
        "activated": activated, "failed": failed,
        "alreadyActive": already, "submitted": submitted,
        "matchedBy": matched_by,
    }

    # LIVE INCIDENT 2026-11-10: when the registry is rate-limited, the
    # backend refuses to act on a partial agent list and returns
    # throttled=true. Surface a "registry is busy, try again" message
    # instead of "failed".
    if outcome.get("throttled"):
        return _result(
            False, "throttled",
            "The agent registry is busy right now — I couldn't get the full "
            "list of agents, so I held off on activating to avoid missing any. "
            "Nothing has been changed.",
            "Try again in a minute — the registry just needs a moment to catch up.",
            [_action("Try again", "Yes, activate the agents"),
             _action("Not now", "Not now")],
            activation=activation, retryable=True,
        )

    if matched_by is None and not activated and not already and not submitted:
        # Approved zero-activated explanation (failure mode 6) — do NOT advance.
        return _result(
            True, "zero_matched",
            "I couldn't match any built agents to this session, so nothing was "
            "activated — they may have been registered under a different project. "
            "Nothing has been changed.",
            "Want me to check the build status again?",
            [_action("Check build status", "Check the build status again"),
             _action("Stop here", "Stop here")],
            activation=activation,
        )

    set_postfab_marker(session_id, stage="activated", activation=activation)
    _record_stage_progress(session_id, "activated", "Agents activated")
    marker = get_postfab_marker(session_id)
    total = len(activated) + len(failed) + len(already) + len(submitted)

    if failed:
        summary = (
            f"Activated {len(activated) + len(already)} of {total} agents. "
            f"{_join_names(failed)} couldn't be activated — it might need a "
            "governance sign-off before it can run. I'd suggest trying that one again first."
        )
        if submitted:
            summary += (
                f" {_join_names(submitted)} "
                + ("was" if len(submitted) == 1 else "were")
                + " submitted for approval — approve "
                + ("it" if len(submitted) == 1 else "them")
                + " on the Approvals page."
            )
        return _result(
            True, "partial", summary,
            "How would you like to proceed?",
            [_action(f"Retry {_join_names(failed[:1])}", "Retry the failed agent"),
             _action(f"Continue without {_join_names(failed[:1])}", "Continue without the failed agent"),
             _action("Stop here", "Stop here")],
            activation=activation,
        )

    # Submitted-only path: all agents submitted for manual review, none
    # auto-approved. The user must approve on the Approvals page, then
    # come back and activate again.
    if submitted and not activated and not already:
        noun = "agent" if len(submitted) == 1 else "agents"
        summary = (
            f"Done — {len(submitted)} {noun} submitted for approval. "
            "Approve them on the Approvals page, then run Activate agents again."
        )
        return _result(
            True, "submitted_for_approval", summary,
            "Check the Approvals page, then come back and activate.",
            [_action("Check build status", "Check the build status again"),
             _action("Not now", "Not now")],
            activation=activation,
        )

    # Mixed path: some auto-approved, some submitted for manual review.
    if submitted:
        active_count = len(activated) + len(already)
        summary = (
            f"Done — {active_count} agents are now active"
        )
        if already:
            summary += f" ({len(already)} were already active)"
        summary += (
            f" and {len(submitted)} submitted for approval. "
            "Approve them on the Approvals page, then run Activate agents again."
        )
        question, actions = _app_gate(session_id, marker)
        return _result(True, "activated", summary, question, actions, activation=activation)

    if already and activated:
        summary = (
            f"Done — {len(activated)} agents are now active and {len(already)} "
            "were already active; they'll show as Active in your agent list."
        )
    elif already and not activated:
        summary = (
            f"Done — all {len(already)} agents were already active; "
            "they'll show as Active in your agent list."
        )
    else:
        summary = (
            f"Done — all {len(activated)} agents are now active and ready to use; "
            "they'll show as Active in your agent list."
        )

    question, actions = _app_gate(session_id, marker)
    return _result(True, "activated", summary, question, actions, activation=activation)


# --- tool 3: create_agent_app --------------------------------------------------


@tool
@releases_unconsumed_consent
def create_agent_app(confirmed_name: str = "") -> str:
    """Propose or create the Agent App for this session (consent step 2 of 4).

    Call with NO confirmed_name first: it returns a name PROPOSAL from the
    project (no changes are made). Only after the user confirms or renames,
    call again with confirmed_name to actually create the app.

    Args:
        confirmed_name: The user-confirmed app name; leave empty to propose.

    Returns:
        JSON with the proposal or creation result, a conversational summary,
        and the consent question for the next gate.
    """
    session_id = request_context.current_session_id()
    marker = get_postfab_marker(session_id)
    if marker.get("appId"):
        question, actions = _next_gate(session_id, marker)
        return _result(
            True, "already_done",
            f"The app '{marker.get('appName') or 'for this project'}' is already "
            "created — you'll find it in your Apps list.",
            question, actions, app_id=marker["appId"],
        )

    if not (confirmed_name or "").strip():
        proposed = _propose_app_name(session_id)
        return _result(
            True, "proposal",
            f"I can create a new app named '{proposed}' to bring your agents together.",
            f"Shall I create '{proposed}', or would you like a different name?",
            [_action(f"Create '{proposed}'", f"Yes, create the app named {proposed}"),
             _action("Choose a different name", "I'd like a different name"),
             _action("Not now", "Not now")],
            proposed_name=proposed,
        )

    name = confirmed_name.strip()
    try:
        consent_handle = require_consent(session_id, "create_agent_app")
    except ConsentRequired:
        question, actions = _app_gate(session_id, marker)
        return _consent_refusal("create_agent_app", question, actions)

    try:
        data = appsync_client.execute(
            _CREATE_APP_MUTATION,
            {"sessionId": session_id, "name": name,
             "description": "Agents and workflow captured from an intake session"},
            session_id,
        )
    except AppSyncError as err:
        return _error_return(session_id, err, "creating the app")

    # Consume consent AFTER the privileged mutation succeeds.
    consume_consent(consent_handle)

    record = data.get("intakeCreateApp") or {}
    app_id = record.get("appId")
    app_name = record.get("name") or name
    if not app_id:
        return _error_return(
            session_id,
            AppSyncError("createApp returned no appId", retryable=True, error_type="EmptyResult"),
            "creating the app",
        )

    set_postfab_marker(session_id, stage="app_created", appId=app_id, appName=app_name)
    _record_stage_progress(session_id, "app_created", "Agent app created")
    question, actions = _blueprint_gate()
    summary = f"Created the app '{app_name}' — you'll find it in your Apps list."
    extras = {"app_id": app_id, "app_name": app_name}
    # The backend binds the session's activated agents at creation; surface
    # the count when the result carries them (itemized partial success: only
    # successfully-linked agents appear in agentBindings).
    linked = len(record.get("agentBindings") or [])
    if linked:
        noun = "agent" if linked == 1 else "agents"
        summary += f" I've linked {linked} {noun} from this session to it."
        extras["linked_agents"] = linked
    return _result(True, "created", summary, question, actions, **extras)


# --- tool 4: generate_process_blueprint -----------------------------------------


def _compose_steps(session_id: str, td2: str, plan: str, available: list[str]) -> list[dict]:
    """LLM-compose the ordered process steps from the design documents."""
    fenced_td2 = fence_untrusted(td2, source="s3_document")
    fenced_plan = fence_untrusted(plan, source="fabrication_plan")
    raw = _llm(
        "You turn technical design documents into an ordered agent workflow. "
        "Return only valid JSON.",
        f"""From the Agent Definitions and the fabrication plan below, produce the
business-process workflow as a JSON array. Each item must be:
- "agent": an agent name, chosen ONLY from this list: {json.dumps(available)}
- "depends_on": array of agent names (from the same list) whose output this agent consumes

Order the array by process sequence. Use every relevant agent from the list at
most once. Return ONLY the JSON array, no markdown.

## Agent Definitions
{fenced_td2}

## Fabrication Plan
{fenced_plan}""",
    )
    steps = json.loads(raw)
    if not isinstance(steps, list):
        raise ValueError("steps must be a JSON array")
    return steps


# --- human step labels (canvas node names) --------------------------------------
#
# Fabricated agents register under snake_case names
# ('invoice_intake_classifier_agent'); the design documents show the human
# Title Case labels ('Invoice Intake Classifier Agent'). Node names must be
# the HUMAN labels — the canvas renders node.name verbatim, and raw
# snake_case ids violate the copy rules.

_AGENT_KEY_NORMALIZER = re.compile(r"[^a-z0-9]+")
_TABLE_SEPARATOR_CHARS = frozenset("-: ")


def _agent_label_key(name: str) -> str:
    """Case/punctuation-insensitive key: 'Invoice Intake Classifier Agent'
    and 'invoice_intake_classifier_agent' collide on purpose."""
    return _AGENT_KEY_NORMALIZER.sub("_", name.lower()).strip("_")


_EMPHASIS_BOLD = re.compile(r"\*\*(.+?)\*\*")
_EMPHASIS_WRAPPERS = ("__", "*", "`")


def _strip_markdown_emphasis(text: str) -> str:
    """The text without markdown emphasis markers.

    A design document writes a heading or a table cell in bold ('**Arbiter
    Agent**'); the marker is formatting, not part of the name. Removes bold
    pairs ('**x**', also inside the text), then a marker pair that wraps the
    whole text ('__x__', '*x*', '`x`'). A lone '*' or an underscore inside a
    word is not emphasis and stays.
    """
    out = _EMPHASIS_BOLD.sub(r"\1", text.strip())
    previous = None
    while previous != out:
        previous = out
        for marker in _EMPHASIS_WRAPPERS:
            size = len(marker)
            if len(out) > 2 * size and out.startswith(marker) and out.endswith(marker):
                out = out[size:-size].strip()
    return out


def _design_label_map(*documents: str) -> dict[str, str]:
    """Candidate human labels from the design docs, keyed by normalized name.

    Candidates: markdown headings (the plan's '### <Agent>' spec sections,
    td_2 agent-definition headings) and first-column table cells (the plan's
    status table). Non-agent candidates are harmless — they only matter when
    a registry name normalizes to the same key. First writer wins.
    """
    labels: dict[str, str] = {}
    for document in documents:
        for line in (document or "").split("\n"):
            stripped = line.strip()
            candidate = None
            if stripped.startswith("#"):
                candidate = stripped.lstrip("#").strip()
            elif stripped.startswith("|"):
                cells = [c.strip() for c in stripped.strip("|").split("|")]
                first = cells[0] if cells else ""
                if first and first != "Agent" and not set(first) <= _TABLE_SEPARATOR_CHARS:
                    candidate = first
            if candidate:
                candidate = _strip_markdown_emphasis(candidate)
            if candidate:
                key = _agent_label_key(candidate)
                if key and key not in labels:
                    labels[key] = candidate
    return labels


def _humanize_agent_name(name: str) -> str:
    """snake_case -> Title Case with spaces ('payment_matching_agent' ->
    'Payment Matching Agent'). Interior capitals survive ('AgentA')."""
    words = [w for w in name.split("_") if w]
    return " ".join(w[:1].upper() + w[1:] for w in words) or name


def _display_step_label(registry_name: str, design_labels: dict[str, str]) -> str:
    """The human step label for one registry agent name: the matching
    design-doc label when one exists, else the humanized registry name.
    Never returns underscores."""
    label = design_labels.get(_agent_label_key(registry_name)) or registry_name
    if "_" in label:
        label = _humanize_agent_name(label)
    return label


def _layout_positions(node_ids: list[str], edges: list[tuple[str, str]]) -> dict[str, dict]:
    """Deterministic layered layout: x = 100 + 300*depth, y = 200 + 250*lane.

    Raises ValueError on a cycle so the caller can fall back to a linear chain.
    """
    preds: dict[str, list[str]] = {n: [] for n in node_ids}
    succs: dict[str, list[str]] = {n: [] for n in node_ids}
    for src, tgt in edges:
        preds[tgt].append(src)
        succs[src].append(tgt)

    # Kahn topological order (cycle detection).
    in_deg = {n: len(preds[n]) for n in node_ids}
    queue = [n for n in node_ids if in_deg[n] == 0]
    topo: list[str] = []
    while queue:
        node = queue.pop(0)
        topo.append(node)
        for nxt in succs[node]:
            in_deg[nxt] -= 1
            if in_deg[nxt] == 0:
                queue.append(nxt)
    if len(topo) != len(node_ids):
        raise ValueError("cycle detected in composed workflow")

    depth = {n: 0 for n in node_ids}
    for node in topo:
        for nxt in succs[node]:
            depth[nxt] = max(depth[nxt], depth[node] + 1)

    lanes: dict[int, int] = {}
    positions: dict[str, dict] = {}
    for node in topo:
        lane = lanes.get(depth[node], 0)
        lanes[depth[node]] = lane + 1
        positions[node] = {"x": 100 + 300 * depth[node], "y": 200 + 250 * lane}
    return positions


def _is_weakly_connected(node_ids: list[str], edges: list[tuple[str, str]]) -> bool:
    if len(node_ids) <= 1:
        return True
    adjacency: dict[str, set[str]] = {n: set() for n in node_ids}
    for src, tgt in edges:
        adjacency[src].add(tgt)
        adjacency[tgt].add(src)
    seen = {node_ids[0]}
    stack = [node_ids[0]]
    while stack:
        for neighbour in adjacency[stack.pop()]:
            if neighbour not in seen:
                seen.add(neighbour)
                stack.append(neighbour)
    return len(seen) == len(node_ids)


def _build_envelope(name: str, node_ids: list[str], edges: list[tuple[str, str]],
                    node_names: dict[str, str] | None = None) -> dict:
    """Canonical WorkflowDefinition envelope (matches the seed-blueprint shape).

    ``node_names`` maps node id (registry recordId) -> human-readable step/
    agent name. Emitted as the optional per-node ``name`` so the canvas label
    chain never falls back to showing a raw recordId on catalog miss.
    """
    try:
        positions = _layout_positions(node_ids, edges)
        connected = _is_weakly_connected(node_ids, edges)
    except ValueError:
        connected = False
    if not connected:
        # Fallback: linear chain in given order — always connected + acyclic.
        edges = [(node_ids[i], node_ids[i + 1]) for i in range(len(node_ids) - 1)]
        positions = _layout_positions(node_ids, edges)

    now = datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")
    display = node_names or {}
    return {
        "version": "1.0.0",
        "id": str(uuid.uuid4()),
        "name": name,
        "createdAt": now,
        "updatedAt": now,
        "nodes": [
            {"id": node_id, "agentId": node_id,
             **({"name": display[node_id]} if display.get(node_id) else {}),
             "position": positions[node_id], "configuration": {}}
            for node_id in node_ids
        ],
        "edges": [
            {"id": f"e-{index}", "source": src, "target": tgt,
             "sourceHandle": "output", "targetHandle": "input"}
            for index, (src, tgt) in enumerate(edges)
        ],
    }


@tool
@releases_unconsumed_consent
def generate_process_blueprint(regenerate: bool = False) -> str:
    """Generate and publish the process blueprint (consent step 3 of 4).

    Composes the captured business process from the technical design and
    fabrication plan into a workflow blueprint whose steps are the real
    fabricated agents. Only call after the user has explicitly confirmed.

    Args:
        regenerate: Pass True ONLY when the user explicitly chose the
            'Regenerate the blueprint' action on an already-published
            blueprint. Publishes a fresh blueprint and re-opens the import
            gate; any workflow imported from the old blueprint stays in the
            app until the user removes it there.

    Returns:
        JSON with the blueprint result, a conversational summary, and the
        consent question for the import gate.
    """
    session_id = request_context.current_session_id()
    marker = get_postfab_marker(session_id)
    app_name = marker.get("appName") or "your new app"

    already_published = (
        marker.get("blueprintId")
        and _stage_rank(marker.get("stage")) >= _stage_rank("blueprint_created")
    )
    if already_published and not regenerate:
        question, actions = _next_gate(session_id, marker)
        # Consented regeneration escape hatch: without it this branch would
        # return the old blueprint forever. Deferral actions stay last.
        regen_action = _action("Regenerate the blueprint", "Yes, regenerate the blueprint")
        if actions and actions[-1]["label"] in ("Not now", "Stop here", "Done for now"):
            actions = actions[:-1] + [regen_action, actions[-1]]
        else:
            actions = actions + [regen_action]
        return _result(
            True, "already_done",
            "The process blueprint is already generated and published.",
            question, actions, blueprint_id=marker["blueprintId"],
        )

    if not marker.get("appId"):
        question, actions = _app_gate(session_id, marker)
        return _result(
            False, "app_required",
            "We'll need the app in place before I can add a blueprint to it.",
            question, actions,
        )

    try:
        consent_handle = require_consent(session_id, "generate_process_blueprint")
    except ConsentRequired:
        question, actions = _blueprint_gate()
        return _consent_refusal("generate_process_blueprint", question, actions)

    td2 = s3_get(SECTION_KEY.format(session_id=session_id))
    if not td2:
        return _result(
            False, "design_missing",
            "I couldn't find the technical design for this session, which I need "
            "to build the blueprint from. Nothing has been changed.",
            "Want me to try again?",
            [_action("Try again", "Try generating the blueprint again"),
             _action("Stop here", "Stop here")],
        )
    plan = s3_get(PLAN_KEY.format(session_id=session_id)) or ""

    registry = _get_existing_agents()
    resolvable = {name: rec["recordId"] for name, rec in registry.items() if rec.get("recordId")}

    try:
        steps = _compose_steps(session_id, td2, plan, sorted(resolvable))
    except Exception as e:
        logger.warning("blueprint composition failed session=%s: %s", session_id, e)
        return _result(
            False, "composition_failed",
            "I wasn't able to lay out the process steps this time. Nothing has been changed.",
            "Want me to try again?",
            [_action("Try again", "Try generating the blueprint again"),
             _action("Stop here", "Stop here")],
        )

    ordered_names: list[str] = []
    excluded: list[str] = []
    for step in steps:
        agent_name = step.get("agent") if isinstance(step, dict) else None
        if not agent_name or agent_name in ordered_names + excluded:
            continue
        (ordered_names if agent_name in resolvable else excluded).append(agent_name)

    if not ordered_names:
        return _result(
            False, "no_agents",
            "None of the process steps map to built agents yet, so there's "
            "nothing to put in the blueprint. Nothing has been changed.",
            "Want me to try again, or check the build status first?",
            [_action("Try again", "Try generating the blueprint again"),
             _action("Check build status", "Check the build status"),
             _action("Stop here", "Stop here")],
            excluded=excluded,
        )

    name_to_id = {n: resolvable[n] for n in ordered_names}
    # Node names are the HUMAN design-doc step labels (Title Case, spaces) —
    # never the snake_case registry names the canvas would otherwise render.
    design_labels = _design_label_map(td2, plan)
    display_labels = {n: _display_step_label(n, design_labels) for n in ordered_names}
    edges = [
        (name_to_id[dep], name_to_id[step["agent"]])
        for step in steps if isinstance(step, dict) and step.get("agent") in name_to_id
        for dep in (step.get("depends_on") or []) if dep in name_to_id and dep != step["agent"]
    ]
    envelope = _build_envelope(
        f"{app_name} Process", [name_to_id[n] for n in ordered_names], edges,
        node_names={name_to_id[n]: display_labels[n] for n in ordered_names},
    )

    try:
        data = appsync_client.execute(
            _CREATE_BLUEPRINT_MUTATION,
            {"sessionId": session_id, "name": envelope["name"],
             "definition": json.dumps(envelope)},
            session_id,
        )
    except AppSyncError as err:
        return _error_return(session_id, err, "publishing the blueprint")

    outcome = data.get("intakeCreateBlueprint") or {}
    status = outcome.get("status")

    # Consume consent AFTER the privileged mutation succeeds.
    consume_consent(consent_handle)

    if status == "PUBLISHED" and outcome.get("blueprintId"):
        blueprint_id = outcome["blueprintId"]
        node_count = outcome.get("nodeCount") or len(ordered_names)
        # nodeCount rides in the marker so the plan document's Delivered
        # Artifacts section can report the blueprint's step count. Stage is
        # (re)set to blueprint_created — on a regeneration this deliberately
        # re-opens the import gate: the fresh definition id means the
        # backend's already-imported detection treats the next import as a
        # new workflow rather than returning the old one.
        set_postfab_marker(session_id, stage="blueprint_created",
                           blueprintId=blueprint_id, nodeCount=node_count)
        _record_stage_progress(session_id, "blueprint_created", "Process blueprint published")
        summary = (
            f"Done — the blueprint maps your {node_count} agents into "
            f"{node_count} connected steps."
        )
        if regenerate and marker.get("workflowId"):
            # The old import is untouched: importing the new blueprint adds a
            # second workflow; the user removes the old one from the app.
            summary += (
                f" The workflow already in '{app_name}' stays there until "
                "you remove it from the app."
            )
        if excluded:
            summary += (
                f" Note: I left out {_join_names(excluded)} — "
                "not one of the built agents."
            )
        question, actions = _import_gate(app_name)
        return _result(
            True, "published", summary, question, actions,
            blueprint_id=blueprint_id, node_count=node_count,
            steps=[display_labels[n] for n in ordered_names], excluded=excluded,
        )

    if status == "AGENTS_SYNCING":
        # Approved sync-race copy: the button IS the retry — never promise
        # an autonomous retry.
        return _result(
            False, "agents_syncing",
            "Your agents are still being set up behind the scenes — this "
            "usually takes under a minute.",
            "Want me to try again?",
            [_action("Try again", "Try generating the blueprint again"),
             _action("Stop here", "Stop here")],
            retryable=True, excluded=excluded,
        )

    logger.warning(
        "blueprint rejected session=%s status=%s errors=%d",
        session_id, status, len(outcome.get("errors") or []),
    )
    return _result(
        False, "validation_failed",
        "That didn't go through — the blueprint I generated didn't pass "
        "validation. Nothing has been added to your app.",
        "Want me to try generating it again?",
        [_action("Try again", "Try generating the blueprint again"),
         _action("Stop here", "Stop here")],
        retryable=False, excluded=excluded,
    )


# --- tool 5: import_blueprint_to_app --------------------------------------------


@tool
@releases_unconsumed_consent
def import_blueprint_to_app() -> str:
    """Import the published blueprint into the app (consent step 4 of 4).

    The imported workflow stays a draft for the user to review and publish on
    the canvas. Only call after the user has explicitly confirmed.

    Returns:
        JSON with the import result, a conversational summary including where
        to find the workflow, and the closing actions.
    """
    session_id = request_context.current_session_id()
    marker = get_postfab_marker(session_id)
    app_name = marker.get("appName") or "your new app"

    if marker.get("workflowId") and _stage_rank(marker.get("stage")) >= _stage_rank("workflow_imported"):
        # Re-issue the (idempotent) import: the backend returns the existing
        # workflow instead of duplicating it AND re-ensures the app's agent
        # bindings — this heals apps whose workflow was imported before
        # app-level bindings existed. Best-effort: the workflow IS imported,
        # so a failed call never turns this answer into an error. The
        # re-issue can add a new draft workflow (when the user deleted the
        # imported one), so it needs the same consent as the first import.
        if marker.get("blueprintId") and marker.get("appId"):
            try:
                heal_consent = require_consent(session_id, "import_blueprint_to_app")
            except ConsentRequired:
                question, actions = _import_gate(app_name)
                return _consent_refusal("import_blueprint_to_app", question, actions)
            try:
                appsync_client.execute(
                    _IMPORT_MUTATION,
                    {"sessionId": session_id, "blueprintId": marker["blueprintId"],
                     "appId": marker["appId"], "name": f"{app_name} Process"},
                    session_id,
                )
            except AppSyncError as err:
                logger.warning(
                    "already_done binding heal failed session=%s type=%s",
                    session_id, err.error_type,
                )
            else:
                consume_consent(heal_consent)
        question, actions = _final_gate(app_name)
        return _result(
            True, "already_done",
            f"The workflow is already in '{app_name}' — you'll find it in the "
            f"Workflows tab of '{app_name}', saved as a draft.",
            question, actions, workflow_id=marker["workflowId"],
            next_steps=_publish_next_steps(app_name),
        )

    if not marker.get("blueprintId") or not marker.get("appId"):
        question, actions = (
            _blueprint_gate() if marker.get("appId") else _app_gate(session_id, marker)
        )
        return _result(
            False, "blueprint_required" if marker.get("appId") else "app_required",
            "We'll need the blueprint in place before I can add it to the app."
            if marker.get("appId") else
            "We'll need the app in place before I can import a workflow into it.",
            question, actions,
        )

    try:
        consent_handle = require_consent(session_id, "import_blueprint_to_app")
    except ConsentRequired:
        question, actions = _import_gate(app_name)
        return _consent_refusal("import_blueprint_to_app", question, actions)

    try:
        data = appsync_client.execute(
            _IMPORT_MUTATION,
            {"sessionId": session_id, "blueprintId": marker["blueprintId"],
             "appId": marker["appId"], "name": f"{app_name} Process"},
            session_id,
        )
    except AppSyncError as err:
        return _error_return(session_id, err, "importing the workflow")

    # Consume consent AFTER the privileged mutation succeeds.
    consume_consent(consent_handle)

    workflow = data.get("intakeImportBlueprintToApp") or {}
    workflow_id = workflow.get("workflowId")
    if not workflow_id:
        return _error_return(
            session_id,
            AppSyncError("import returned no workflowId", retryable=True, error_type="EmptyResult"),
            "importing the workflow",
        )

    set_postfab_marker(session_id, stage="workflow_imported", workflowId=workflow_id)
    _record_stage_progress(session_id, "workflow_imported", "Workflow imported into app")
    activation = marker.get("activation") or {}
    activated_count = len(activation.get("activated", [])) + len(activation.get("alreadyActive", []))
    question, actions = _final_gate(app_name)
    return _result(
        True, "imported",
        f"Added your workflow to '{app_name}' as a draft — you'll find it in "
        f"the Workflows tab of '{app_name}', saved as a draft. When you're "
        "ready to take it live, I can walk you through the steps to publish "
        "the workflow and then the app.",
        question, actions, workflow_id=workflow_id,
        next_steps=_publish_next_steps(app_name),
        recap=(
            f"All set. Here's what we did: activated {activated_count} agents, "
            f"created the app '{app_name}', and added your process to it as a "
            f"draft workflow. You can open '{app_name}' from your Apps list any "
            "time. Publishing the workflow and then the app is the last "
            "stretch — it ends with an endpoint URL and an API key other "
            "systems can use to call it."
        ),
    )
