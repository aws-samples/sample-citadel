"""Per-request fabrication context — ContextVar-based (CIT-250 pattern).

process_event sets these once from the validated SQS event fields, and
upload_tool_to_s3 / upload_to_s3 read them.  LLM-supplied arguments are
NEVER used for tenant-scoped key construction.
"""
from __future__ import annotations

from contextvars import ContextVar

# org_id: the caller's organisation, validated non-empty by process_event's
# tenancy gate before any fabrication work starts.
fabrication_org_id: ContextVar[str] = ContextVar("fabrication_org_id", default="")

# job_id: the orchestration_id from the SQS event — stable across retries
# for the same fabrication request.  Used as the second segment in the
# tenant-scoped S3 key so every tool in one fabrication run shares a
# prefix that can be listed/cleaned independently.
fabrication_job_id: ContextVar[str] = ContextVar("fabrication_job_id", default="")

# Per-job map {tool_name -> scoped S3 key} recorded by upload_tool_to_s3.
# get_worker_tool consults this FIRST so the same fabrication run can
# retrieve a tool it just uploaded without relying on the registry record
# (which may not exist yet).  The map is reset between runs by
# process_event's finally block.
fabrication_tool_keys: ContextVar[dict[str, str]] = ContextVar(
    "fabrication_tool_keys", default=None,  # type: ignore[arg-type]
)


def record_tool_key(tool_name: str, s3_key: str) -> None:
    """Record a tool's scoped S3 key in the per-job map."""
    keys = fabrication_tool_keys.get(None)
    if keys is None:
        keys = {}
        fabrication_tool_keys.set(keys)
    keys[tool_name] = s3_key


def lookup_tool_key(tool_name: str) -> str | None:
    """Look up a tool's scoped S3 key from the per-job map."""
    keys = fabrication_tool_keys.get(None)
    if keys is None:
        return None
    return keys.get(tool_name)


# Per-job map {basename -> (s3_key, sha256)} recorded by upload_agent_to_s3
# (CIT-625). store_agent_config_registry consults it: a model-chosen
# ``file_name`` is accepted only when this job uploaded a file with that
# basename, and the digest it stamps on the record is the one computed at
# upload time, never a value the model supplied. process_event installs a
# real dict before any tool runs so every tool call (each of which may run in
# a copied context) mutates the same object; ``record_agent_upload`` creates
# one lazily only for callers outside process_event.
fabrication_agent_uploads: ContextVar[dict[str, tuple[str, str]]] = ContextVar(
    "fabrication_agent_uploads", default=None,  # type: ignore[arg-type]
)


def record_agent_upload(basename: str, s3_key: str, sha256: str) -> None:
    """Record an agent file uploaded by this job: ``basename -> (s3_key, sha256)``."""
    uploads = fabrication_agent_uploads.get(None)
    if uploads is None:
        uploads = {}
        fabrication_agent_uploads.set(uploads)
    uploads[basename] = (s3_key, sha256)


def lookup_agent_upload(basename: str) -> tuple[str, str] | None:
    """Return ``(s3_key, sha256)`` for an agent file this job uploaded, else None."""
    uploads = fabrication_agent_uploads.get(None)
    if uploads is None:
        return None
    return uploads.get(basename)
