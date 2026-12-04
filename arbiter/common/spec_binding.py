"""Capability rule: a code-generating tool must bind to an APPROVED
ExecutionSpecification (QT2A-4, enforced at fabrication and again at dispatch).

Shared by the fabricator (``fabricator/tools_config.py``, which re-exports
these names) and the worker (``workerWrapper/index.py``) so the
fabrication-time and dispatch-time checks cannot drift (QT3-6). It lives in
``common`` because that package ships in the ``ArbiterCatalogLayer`` that every
arbiter Lambda mounts, whereas the worker bundle contains only
``arbiter/workerWrapper/``: a worker that imported ``tools_config`` could never
resolve it in the deployed layout, so the dispatch gate had nothing to run
(CIT-578).

``is_code_generating`` is pure. ``assert_spec_approved`` reads one DynamoDB row;
the resource is injected by the caller or built lazily here.
"""

from __future__ import annotations

import os

_dynamodb = None


class FabricationError(Exception):
    """Raised when a tool manifest violates the capability rule (QT2A-4), or
    when a bound ExecutionSpecification cannot be shown to be APPROVED."""


def _get_dynamodb():
    """Lazily construct the boto3 DynamoDB resource. Cached per process."""
    global _dynamodb
    if _dynamodb is None:
        import boto3

        _dynamodb = boto3.resource("dynamodb")
    return _dynamodb


def is_code_generating(tool_manifest: dict) -> bool:
    """Return True iff the tool manifest declares code-generating outputs.

    Rule (QT2A-4 + R4 conservative default):
      - `outputs` missing entirely → True (conservative default)
      - `outputs` is a list containing the literal string 'code' → True
      - `outputs` is an empty list or a list without 'code' → False
      - `outputs` present but not a list → ValueError (malformed manifest)

    This function is pure — no I/O, safe in hot paths.
    """
    if "outputs" not in tool_manifest:
        # R4: absence of the field is treated as code-generating so that a
        # malformed or legacy manifest cannot silently bypass the binding rule.
        return True

    outputs = tool_manifest["outputs"]
    if not isinstance(outputs, list):
        raise ValueError(
            "tool manifest 'outputs' must be a list; got " f"{type(outputs).__name__}"
        )

    # Case-sensitive membership check — the governance rule fixes the token.
    return "code" in outputs


def assert_spec_approved(
    spec_id: str,
    *,
    table_name: str | None = None,
    ddb_resource=None,
    org_id: str | None = None,
    tool_id: str | None = None,
) -> None:
    """Verify that `spec_id` resolves to an APPROVED row in the
    ExecutionSpecifications DynamoDB table, scoped by org and tool.

    Args:
        spec_id: The specification identifier.
        table_name: Override for the EXECUTION_SPECS_TABLE env var.
        ddb_resource: Injected boto3 resource for test stubbing; defaults to
            the lazily-constructed module-level resource only if None.
        org_id: When supplied, the spec row's ``orgId`` must match. A
            mismatch raises ``FabricationError`` (cross-org spec denied).
            A spec row missing ``orgId`` is also refused (fail closed).
        tool_id: When supplied, the spec row's ``toolId`` (if present) must
            match. A mismatch raises ``FabricationError`` (cross-tool spec
            denied). Spec rows without a ``toolId`` are accepted for
            backward compatibility with pre-H2 rows.

    Raises:
        FabricationError: row missing, status != 'APPROVED', org mismatch,
            tool mismatch, or the table name cannot be resolved.
    """
    resolved_table = table_name or os.environ.get("EXECUTION_SPECS_TABLE")
    if not resolved_table:
        raise FabricationError(
            "EXECUTION_SPECS_TABLE is not configured; cannot verify spec"
        )

    resource = ddb_resource if ddb_resource is not None else _get_dynamodb()
    table = resource.Table(resolved_table)

    response = table.get_item(Key={"specId": spec_id})
    item = response.get("Item") if response else None
    if not item:
        raise FabricationError("spec not found")

    status = item.get("status")
    if status != "APPROVED":
        raise FabricationError(f"spec {spec_id} is not APPROVED (status={status})")

    # H2 hardening: org-scope check (finding 01a1ebbc4847).
    # A spec from org-A must never satisfy the gate for org-B.
    if org_id:
        spec_org = item.get("orgId", "")
        if not spec_org or spec_org != org_id:
            raise FabricationError(
                f"spec {spec_id} belongs to org '{spec_org}', "
                f"dispatch org is '{org_id}' — cross-org spec denied"
            )

    # H2 hardening: tool↔spec linkage check.
    # A spec approved for tool-X must never satisfy unrelated tool-Y.
    # Spec rows without a toolId are accepted (backward-compat with
    # pre-H2 registrations); rows WITH a toolId must match exactly.
    if tool_id:
        spec_tool = item.get("toolId", "")
        if spec_tool and spec_tool != tool_id:
            raise FabricationError(
                f"spec {spec_id} is bound to tool '{spec_tool}', "
                f"not '{tool_id}' — cross-tool spec denied"
            )
