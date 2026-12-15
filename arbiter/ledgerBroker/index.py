"""Tool-execution ledger broker (CIT-834).

The agent child that runs agent code holds no credential for the tool-execution
ledger: its session (when it has one) can only call this function's URL. The
idempotency hook in the child asks this broker to reserve, read, finalize or
release a tool call's ledger row, and the broker, which holds the ledger grants,
does it. The broker follows the shape of the capability brokers
(``backend/src/capabilities/broker.ts``): a function URL with auth type AWS_IAM
that AWS verifies before the function runs.

What the broker decides, in this order, and refuses on anything else:

1. Identity. The caller is the assumed role ``citadel-agent-<agentId>`` of this
   account and partition, read from ``requestContext.authorizer.iam.userArn``,
   which the platform sets. Nothing in the body names an agent or an
   organisation, and a key in the body that looks like one is ignored.
2. The run. The execution row (read server-side, strongly consistent) must name
   an organisation, must not be terminal, and must hold the node as ``running``.
   The workflow definition snapshot of the row must give that node to the
   signed agent (``node.agentId``). Another agent's node is refused.
3. The key. The broker builds the partition key itself from the row's
   organisation and the execution id. The sort key is accepted only in the two
   shapes of ``workerWrapper/tool_idempotency.py`` and only with the verified
   node id in front, then rebuilt from its parts; a key of another node (or of
   no node) is refused, so a child cannot write, finalize or read a sibling
   node's row.
4. The step. ``reserve`` needs the dispatch generation and is fenced against the
   row in the same transaction as the write (the ledger's own fence); the other
   steps are the ledger's own steps on that key.

Every refusal fails closed: the caller learns a status and a short code, and the
identity and run refusals all answer the same opaque 403. A ledger error is a
502 and an unexpected error a 500; nothing is served as success on an error.

Residual, accepted and documented (docs/TOOL_IDEMPOTENCY.md): a hostile child can
name another running execution of its own agent, and can reserve or finalize its
own node's keys in any way. The ledger is a dedupe table, not an audit record.
"""

from __future__ import annotations

import base64
import json
import logging
import os
import re
from decimal import Decimal
from typing import Any

import boto3
from botocore.exceptions import BotoCoreError, ClientError

from governance import tool_execution_ledger as ledger

logger = logging.getLogger(__name__)

AGENT_ROLE_PREFIX = "citadel-agent-"
MAX_REQUEST_BYTES = 6 * 1024 * 1024
# Lambda's response limit is 6 MB; stay under it so a large replay is refused
# by the broker instead of being cut by the platform.
MAX_RESPONSE_BYTES = 5 * 1024 * 1024
TERMINAL_EXECUTION_STATUSES = frozenset({"completed", "failed", "cancelled"})

_ASSUMED_AGENT_ROLE_RE = re.compile(
    r"^arn:(aws[a-z-]*):sts::(\d{12}):assumed-role/"
    + re.escape(AGENT_ROLE_PREFIX)
    + r"([\w+=,.@-]{1,50})/[\w+=,.@-]{2,64}$"
)
_FUNCTION_ARN_RE = re.compile(
    r"^arn:(aws[a-z-]*):lambda:[a-z0-9-]+:(\d{12}):function:[\w-]{1,64}(?::[\w$-]+)?$"
)
_EXECUTION_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$")
# A node id may hold any character except the key delimiter and controls.
_NODE_ID_RE = re.compile(r"^[^#\x00-\x1f\x7f]{1,256}$")
_TOOL_SOURCE = r"[A-Za-z0-9_.:-]{1,128}"
_HASH_SOURCE = r"[0-9a-f]{64}"
# ``tool_idempotency.build_sort_key`` without its node prefix.
_POSITIONAL_RE = re.compile(
    rf"^(\d{{1,9}})#({_TOOL_SOURCE})#({_HASH_SOURCE})(#comp)?$"
)
# ``tool_idempotency.build_identity_sort_key`` without its node prefix.
_IDENTITY_RE = re.compile(rf"^({_TOOL_SOURCE})#({_HASH_SOURCE})#(\d{{1,9}})$")
_ERROR_TYPE_RE = re.compile(r"^[A-Za-z0-9_.:-]{1,128}$")

OPS = ("reserve", "get", "finalize_success", "finalize_failure", "release")


class Refusal(Exception):
    """A request the broker refuses; ``status`` and ``code`` go to the caller."""

    def __init__(self, status: int, code: str, reason: str = "") -> None:
        super().__init__(code)
        self.status = status
        self.code = code
        self.reason = reason or code


def _forbidden(reason: str) -> Refusal:
    # One opaque answer for every identity and run refusal; the reason is logged.
    return Refusal(403, "forbidden", reason)


def _invalid(reason: str) -> Refusal:
    return Refusal(400, "invalid_request", reason)


# --------------------------------------------------------------------------
# Identity
# --------------------------------------------------------------------------


def _self_account(context: Any) -> tuple[str, str]:
    arn = getattr(context, "invoked_function_arn", None)
    match = _FUNCTION_ARN_RE.fullmatch(arn) if isinstance(arn, str) else None
    if match is None:
        raise Refusal(500, "internal", "own function arn unreadable")
    return match.group(1), match.group(2)


def resolve_agent(event: Any, context: Any) -> str:
    """The agent id of the signed caller; raises ``Refusal`` for anyone else."""
    partition, account = _self_account(context)
    try:
        iam = event["requestContext"]["authorizer"]["iam"]
        user_arn = iam["userArn"]
        signed_account = iam.get("accountId")
    except (KeyError, TypeError, AttributeError):
        raise _forbidden("unsigned") from None
    if not isinstance(user_arn, str) or not user_arn:
        raise _forbidden("unsigned")
    match = _ASSUMED_AGENT_ROLE_RE.fullmatch(user_arn)
    if match is None:
        raise _forbidden("not_agent_role")
    arn_partition, arn_account, agent_id = match.groups()
    if arn_partition != partition or arn_account != account:
        raise _forbidden("other_account")
    if signed_account is not None and signed_account != arn_account:
        raise _forbidden("other_account")
    return agent_id


# --------------------------------------------------------------------------
# Request
# --------------------------------------------------------------------------


def _parse_body(event: Any) -> dict[str, Any]:
    body = event.get("body") if isinstance(event, dict) else None
    if not isinstance(body, str) or not body:
        raise _invalid("no body")
    if event.get("isBase64Encoded"):
        try:
            body = base64.b64decode(body, validate=True).decode("utf-8")
        except (ValueError, UnicodeDecodeError):
            raise _invalid("bad encoding") from None
    if len(body) > MAX_REQUEST_BYTES:
        raise Refusal(413, "request_too_large")
    try:
        parsed = json.loads(body)
    except ValueError:
        raise _invalid("not json") from None
    if not isinstance(parsed, dict):
        raise _invalid("not an object")
    return parsed


def _text(request: dict[str, Any], key: str, pattern: re.Pattern[str]) -> str:
    value = request.get(key)
    if not isinstance(value, str) or pattern.fullmatch(value) is None:
        raise _invalid(f"bad {key}")
    return value


def _generation(request: dict[str, Any]) -> int:
    value = request.get("generation")
    if isinstance(value, bool) or not isinstance(value, int) or not 0 <= value <= 10**9:
        raise _invalid("bad generation")
    return value


def build_positional_sort_key(
    node_id: str, call_index: int, tool_name: str, hash_hex: str, compensation: bool
) -> str:
    base = f"{node_id}#{call_index}#{tool_name}#{hash_hex}"
    return f"{base}#comp" if compensation else base


def build_identity_sort_key(
    node_id: str, tool_name: str, hash_hex: str, occurrence: int
) -> str:
    return f"{node_id}#{tool_name}#{hash_hex}#{occurrence}"


def checked_sort_key(request: dict[str, Any], node_id: str) -> tuple[str, str]:
    """The sort key of the request as the broker builds it, and its tool name.

    Accepts only the node's own key shapes: the verified node id, ``#``, then a
    positional or an identity tail. The key is taken apart and rebuilt, so what
    reaches the ledger is a key the broker made.
    """
    sk = request.get("sk")
    prefix = f"{node_id}#"
    if not isinstance(sk, str) or not sk.startswith(prefix) or len(sk) > 1024:
        raise _invalid("sort key is not this node's")
    tail = sk[len(prefix):]
    positional = _POSITIONAL_RE.fullmatch(tail)
    if positional is not None:
        index, tool, digest, comp = positional.groups()
        rebuilt = build_positional_sort_key(node_id, int(index), tool, digest, bool(comp))
        # The index is digits only; refuse a form that does not rebuild equal
        # (a leading zero), so one call has one key.
        if rebuilt != sk:
            raise _invalid("sort key is not canonical")
        return rebuilt, tool
    identity = _IDENTITY_RE.fullmatch(tail)
    if identity is not None:
        tool, digest, occurrence = identity.groups()
        rebuilt = build_identity_sort_key(node_id, tool, digest, int(occurrence))
        if rebuilt != sk:
            raise _invalid("sort key is not canonical")
        return rebuilt, tool
    raise _invalid("sort key shape")


# --------------------------------------------------------------------------
# The run
# --------------------------------------------------------------------------

_ddb_resource: Any = None


def _executions_table() -> Any:
    global _ddb_resource
    name = os.environ.get("EXECUTIONS_TABLE")
    if not name:
        raise Refusal(500, "internal", "EXECUTIONS_TABLE not configured")
    if _ddb_resource is None:
        _ddb_resource = boto3.resource("dynamodb")
    return _ddb_resource.Table(name)


def _node_agent(snapshot: Any, node_id: str) -> str | None:
    if isinstance(snapshot, (str, bytes)):
        try:
            snapshot = json.loads(snapshot)
        except ValueError:
            return None
    if not isinstance(snapshot, dict):
        return None
    nodes = snapshot.get("nodes")
    if not isinstance(nodes, list):
        return None
    found: list[Any] = [
        n.get("agentId") for n in nodes if isinstance(n, dict) and n.get("id") == node_id
    ]
    # A node id that appears twice, or a node without an agent, is not a run
    # the broker can attribute: refuse.
    if len(found) != 1 or not isinstance(found[0], str) or not found[0]:
        return None
    return found[0]


def authorise_run(agent_id: str, execution_id: str, node_id: str) -> str:
    """The organisation of the run, once the signed agent owns the running node."""
    try:
        item = (
            _executions_table().get_item(
                Key={"executionId": execution_id},
                ConsistentRead=True,
                ProjectionExpression="orgId, #st, workflowDefinitionSnapshot, nodeResults.#nid",
                ExpressionAttributeNames={"#st": "status", "#nid": node_id},
            )
        ).get("Item")
    except (ClientError, BotoCoreError):
        raise Refusal(502, "ledger_error", "execution read failed") from None
    if not isinstance(item, dict):
        raise _forbidden("no such execution")
    org_id = item.get("orgId")
    if not isinstance(org_id, str) or not org_id or "#" in org_id:
        raise _forbidden("execution has no usable organisation")
    if item.get("status") in TERMINAL_EXECUTION_STATUSES:
        raise _forbidden("execution is terminal")
    node = (item.get("nodeResults") or {}).get(node_id)
    if not isinstance(node, dict) or node.get("status") != "running":
        raise _forbidden("node is not running")
    owner = _node_agent(item.get("workflowDefinitionSnapshot"), node_id)
    if owner is None or owner != agent_id:
        raise _forbidden("node is not this agent's")
    return org_id


# --------------------------------------------------------------------------
# Steps
# --------------------------------------------------------------------------


def _plain(value: Any) -> Any:
    if isinstance(value, Decimal):
        return int(value) if value == value.to_integral_value() else float(value)
    return value


def _public_row(pk: str, row: dict[str, Any] | None) -> dict[str, Any] | None:
    """What a caller may see of a ledger row: its state, and a completed row's
    recorded result inline (an offloaded result is fetched here, with the
    ledger's own org-prefix check, so the caller needs no S3 grant)."""
    if row is None:
        return None
    out: dict[str, Any] = {}
    for key in ("status", "toolName", "errorType", "retryable", "outcomeIndeterminate",
                "createdAt", "updatedAt"):
        if key in row:
            out[key] = _plain(row[key])
    if row.get("status") == ledger.STATUS_COMPLETED:
        recorded = ledger._recorded_result(row, pk)
        out["result"] = json.dumps(
            recorded, sort_keys=True, separators=(",", ":"), ensure_ascii=False, default=str
        )
    return out


def _reserve(request: dict[str, Any], pk: str, sk: str, tool: str,
             execution_id: str, node_id: str) -> dict[str, Any]:
    generation = _generation(request)
    result = ledger.reserve(
        pk, sk, tool_name=tool, dispatch_generation=generation,
        execution_id=execution_id, node_id=node_id,
    )
    return {
        "outcome": result.outcome.value,
        "reclaimed": bool(result.reclaimed),
        "row": _public_row(pk, result.row),
    }


def _finalize_failure(request: dict[str, Any], pk: str, sk: str) -> dict[str, Any]:
    error_type = _text(request, "errorType", _ERROR_TYPE_RE)
    retryable = request.get("retryable")
    indeterminate = request.get("outcomeIndeterminate", False)
    if not isinstance(retryable, bool) or not isinstance(indeterminate, bool):
        raise _invalid("bad flags")
    ledger.finalize_failure(
        pk, sk, error_type=error_type, retryable=retryable,
        outcome_indeterminate=indeterminate,
    )
    return {"ok": True}


def execute(op: str, request: dict[str, Any], agent_id: str) -> dict[str, Any]:
    execution_id = _text(request, "executionId", _EXECUTION_ID_RE)
    node_id = _text(request, "nodeId", _NODE_ID_RE)
    sk, tool = checked_sort_key(request, node_id)
    org_id = authorise_run(agent_id, execution_id, node_id)
    pk = f"{org_id}#{execution_id}"

    if op == "reserve":
        return _reserve(request, pk, sk, tool, execution_id, node_id)
    if op == "get":
        return {"row": _public_row(pk, ledger.get(pk, sk))}
    if op == "finalize_success":
        if "result" not in request:
            raise _invalid("no result")
        ledger.finalize_success(pk, sk, result=request["result"])
        return {"ok": True}
    if op == "finalize_failure":
        return _finalize_failure(request, pk, sk)
    if op == "release":
        ledger.release(pk, sk)
        return {"ok": True}
    raise _invalid("unknown op")  # pragma: no cover - checked by the caller


# --------------------------------------------------------------------------
# Handler
# --------------------------------------------------------------------------


def _response(status: int, body: dict[str, Any]) -> dict[str, Any]:
    payload = json.dumps(body, separators=(",", ":"), default=str)
    if len(payload.encode("utf-8")) > MAX_RESPONSE_BYTES:
        status, payload = 502, json.dumps({"error": "response_too_large"})
    return {
        "statusCode": status,
        "headers": {"Content-Type": "application/json"},
        "body": payload,
    }


def _log(level: int, action: str, **fields: Any) -> None:
    logger.log(level, json.dumps({"component": "ToolLedgerBroker", "action": action, **fields}))


def handler(event: Any, context: Any) -> dict[str, Any]:
    agent_id = ""
    try:
        agent_id = resolve_agent(event, context)
        request = _parse_body(event)
        op = request.get("op")
        if op not in OPS:
            raise _invalid("unknown op")
        return _response(200, execute(op, request, agent_id))
    except Refusal as refusal:
        _log(logging.WARNING, "refused", status=refusal.status, reason=refusal.reason,
             agentId=agent_id or None)
        return _response(refusal.status, {"error": refusal.code})
    except ledger.StaleWorkerFencedError:
        _log(logging.WARNING, "stale_worker", agentId=agent_id)
        return _response(409, {"error": "stale_worker"})
    except ledger.LedgerError as exc:
        _log(logging.ERROR, "ledger_error", agentId=agent_id, error=type(exc).__name__)
        return _response(502, {"error": "ledger_error"})
    except Exception as exc:  # noqa: BLE001 - nothing is served as success on an error
        _log(logging.ERROR, "internal_error", agentId=agent_id or None, error=type(exc).__name__)
        return _response(500, {"error": "internal"})
