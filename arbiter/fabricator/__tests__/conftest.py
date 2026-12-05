"""Fabricator test defaults for the per-job upload maps (CIT-625).

``store_agent_config_registry`` and ``store_tool_config_registry`` now refuse a
file the job did not upload. Most fabricator tests exercise other behaviour
(metadata shape, idempotency, status handling) and call the store tools
directly with a made-up ``file_name``, so each test starts with permissive
maps that report every basename as uploaded. A test that checks the refusal
installs its own empty map (``fabrication_agent_uploads.set({})``), which
replaces this default for that test.
"""
from __future__ import annotations

import pytest

from fabrication_context import fabrication_agent_uploads, fabrication_tool_keys

DEFAULT_SHA256 = "0" * 64


class _AnyAgentUpload(dict):
    """Reports every basename as uploaded under a fixed job prefix."""

    def get(self, key, default=None):  # noqa: D102
        return (f"agents/test-org/test-job/{key}", DEFAULT_SHA256)


class _AnyToolKey(dict):
    """Reports every tool basename as uploaded under a fixed job prefix."""

    def get(self, key, default=None):  # noqa: D102
        return f"tools/test-org/test-job/{key}"


@pytest.fixture(autouse=True)
def _permissive_job_upload_maps():
    agent_token = fabrication_agent_uploads.set(_AnyAgentUpload())
    tool_token = fabrication_tool_keys.set(_AnyToolKey())
    yield
    fabrication_agent_uploads.reset(agent_token)
    fabrication_tool_keys.reset(tool_token)
