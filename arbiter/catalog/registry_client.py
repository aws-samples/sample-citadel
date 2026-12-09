"""Read-only AgentCore Registry lookup for arbiter Python Lambdas.

PR 1 of the AgentCore Registry governance retrofit. Ships the client; PR 4
wires the fabricator design-assessment gate and supervisor load_config
to use it in place of direct AppsTable reads.

Contract
--------
* All read operations return ``None`` / ``[]`` on failure and log a warning.
  Never raise — callers rely on graceful degrade (matches the forward-
  compatible pattern already in ``arbiter/fabricator/design_assessment_gate.py``).
* boto3 client is constructed lazily (QB-013-1) so tests and partial-deploy
  environments can run without AWS credentials.
* ``registry_id`` is the AgentCore Registry ID. Per Decision #9, this is the
  key the governance authority units are scoped to.
* ``record_id`` is the per-record identifier. In the migration window, this
  may be the legacy ``appId`` value; post-migration it is the registry's
  native record ID.
"""
from __future__ import annotations

import json
import logging
import os
from typing import Any

import boto3
from botocore.exceptions import ClientError

logger = logging.getLogger(__name__)

_client = None


def _get_client() -> Any:
    """Lazy boto3 client construction (QB-013-1).

    Returns the cached client after first call. Safe to call from any thread;
    first-call racers produce duplicate clients that the second-wave GC will
    reclaim — acceptable given Lambda single-thread execution model.
    """
    global _client
    if _client is None:
        _client = boto3.client("agent-registry-control")
    return _client


def __reset_client_for_test() -> None:
    """Test-only hook — forces next call to rebuild the cached client."""
    global _client
    _client = None


def get_agent_record(registry_id: str, record_id: str) -> dict | None:
    """Return the RegistryRecord as a dict, or None on any failure.

    Args:
        registry_id: AgentCore Registry ID.
        record_id: Registry record ID (may be legacy appId during migration).

    Returns:
        dict with keys ``recordId``, ``name``, ``description``, ``status``,
        ``customDescriptorContent`` (JSON string, may be None), ``createdAt``,
        ``updatedAt``. Returns None on any error.
    """
    client = _get_client()
    try:
        response = client.get_registry_record(
            registryId=registry_id,
            recordId=record_id,
        )
    except ClientError as exc:
        # registry_id/record_id may carry taint from secret-bearing upstream
        # inputs, and the exception can echo request parameters. Log only the
        # exception class name (safe metadata, no sensitive values).
        logger.warning(
            "Registry get_registry_record failed: %s", type(exc).__name__,
        )
        return None
    return {
        "recordId": response.get("recordId"),
        "name": response.get("displayName"),
        "description": response.get("description"),
        "status": response.get("status"),
        "customDescriptorContent": response.get("customDescriptorContent"),
        "createdAt": response.get("createdAt"),
        "updatedAt": response.get("updatedAt"),
    }


def get_source_project_id(registry_id: str, record_id: str) -> str | None:
    """Return the governance sourceProjectId for a registry record, or None.

    The sourceProjectId lives inside customDescriptorContent JSON (written by
    backend/src/lambda/agent-record-factory.ts registryRecordFromAgentApp).
    Returns None if the record does not exist, has no customDescriptorContent,
    or the JSON lacks a sourceProjectId field.
    """
    record = get_agent_record(registry_id, record_id)
    if record is None:
        return None
    content = record.get("customDescriptorContent")
    if not content:
        return None
    try:
        parsed = json.loads(content)
    except (json.JSONDecodeError, TypeError):
        # registry_id/record_id omitted: may carry taint from secret-bearing
        # upstream inputs. The malformed-JSON condition is the useful signal.
        logger.warning("Malformed customDescriptorContent for a registry record")
        return None
    if not isinstance(parsed, dict):
        return None
    value = parsed.get("sourceProjectId")
    return value if isinstance(value, str) else None


def list_agent_records(registry_id: str, filter_status: str | None = None) -> list[dict]:
    """Return a list of registry record dicts, filtered by status when given.

    Each item has ``recordId``, ``name``, ``status``, ``createdAt`` and
    ``updatedAt``. The two timestamps are handed through as the registry
    returned them (boto3 gives ``datetime`` objects); ``createdAt`` is
    ``None`` when the summary carries none.

    Paginates through the registry. Returns an empty list on any error.
    """
    client = _get_client()
    try:
        kwargs: dict[str, Any] = {"registryId": registry_id}
        if filter_status is not None:
            kwargs["filters"] = [{"key": "status", "values": [filter_status]}]
        items: list[dict] = []
        while True:
            response = client.list_registry_records(**kwargs)
            # Live-oracle-verified (2026-08-02): ListRegistryRecords' real
            # top-level key is `registryRecords`, not `records` (confirmed via
            # a direct live call against a 1,009-record registry — the
            # `records` key returned 0 hits over 21 pages). Mirrors
            # service/agent_intake_single/tools/fabricate.py:340 and
            # arbiter/fabricator/index.py's _find_existing_record_id.
            summaries = response.get("registryRecords")
            if summaries is None:
                summaries = response.get("records", [])
            for summary in summaries:
                items.append({
                    "recordId": summary.get("recordId"),
                    "name": summary.get("displayName"),
                    "status": summary.get("status"),
                    "createdAt": summary.get("createdAt"),
                    "updatedAt": summary.get("updatedAt"),
                })
            next_token = response.get("nextToken")
            if not next_token:
                break
            kwargs["nextToken"] = next_token
    except ClientError as exc:
        logger.warning(
            "Registry list_registry_records failed (registry=%s): %s",
            registry_id, exc,
        )
        return []
    return items
