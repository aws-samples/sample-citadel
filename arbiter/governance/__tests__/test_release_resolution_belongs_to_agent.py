"""``resolve_release`` accepts only a release cut for the agent asked about (CIT-797).

The write side refuses a release that belongs to another agent
(``assertReleaseBelongsToAgent`` in environment-release-pointer-resolver.ts).
The read side did not compare, so a pointer that names another agent's release
resolved. A release row without ``agentTargetId`` cannot prove who it belongs
to and fails closed the same way. No AWS call: the tables are fakes.
"""
from __future__ import annotations

import os
import sys
from typing import Any
from unittest.mock import MagicMock

import pytest

_PROJECT_ROOT = os.path.abspath(
    os.path.join(os.path.dirname(__file__), "..", "..", "..")
)
if _PROJECT_ROOT not in sys.path:
    sys.path.insert(0, _PROJECT_ROOT)

from arbiter.governance import release_resolution as rr  # noqa: E402
from arbiter.governance.release_resolution import (  # noqa: E402
    ReleaseResolutionStatus,
    resolve_release,
    __reset_clients_for_test,
)

SEED_ORG = rr.SEED_SCOPE_ORG_ID


@pytest.fixture(autouse=True)
def _reset() -> None:
    __reset_clients_for_test()
    yield
    __reset_clients_for_test()


def _wire(
    monkeypatch: pytest.MonkeyPatch,
    pointers: dict[tuple[str, str], dict],
    releases: dict[str, dict],
) -> None:
    monkeypatch.setenv("ENVIRONMENT_RELEASE_POINTERS_TABLE", "pointers-table")
    monkeypatch.setenv("AGENT_RELEASES_TABLE", "releases-table")

    pointers_table = MagicMock()
    pointers_table.get_item.side_effect = lambda Key: (
        {"Item": pointers[(Key["orgId"], Key["agentTargetId_environment"])]}
        if (Key["orgId"], Key["agentTargetId_environment"]) in pointers
        else {}
    )
    releases_table = MagicMock()
    releases_table.get_item.side_effect = lambda Key: (
        {"Item": releases[Key["releaseId"]]} if Key["releaseId"] in releases else {}
    )

    def _fake_resource(service_name: str, *a: Any, **kw: Any) -> Any:
        fake = MagicMock()
        fake.Table.side_effect = lambda name: (
            pointers_table if name == "pointers-table" else releases_table
        )
        return fake

    monkeypatch.setattr(rr.boto3, "resource", _fake_resource)


def _pointer(releaseId: str = "rel-1", **extra: Any) -> dict:
    return {"orgId": "org-1", "agentTargetId_environment": "agent-1#PROD",
            "releaseId": releaseId, **extra}


def test_release_cut_for_the_agent_resolves(monkeypatch: pytest.MonkeyPatch) -> None:
    _wire(
        monkeypatch,
        {("org-1", "agent-1#PROD"): _pointer()},
        {"rel-1": {"releaseId": "rel-1", "orgId": "org-1", "agentTargetId": "agent-1"}},
    )

    result = resolve_release("org-1", "agent-1", "PROD")

    assert result.status == ReleaseResolutionStatus.RESOLVED


def test_pointer_naming_another_agents_release_is_lookup_failed(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _wire(
        monkeypatch,
        {("org-1", "agent-1#PROD"): _pointer()},
        {"rel-1": {"releaseId": "rel-1", "orgId": "org-1", "agentTargetId": "agent-2"}},
    )

    result = resolve_release("org-1", "agent-1", "PROD")

    assert result.status == ReleaseResolutionStatus.LOOKUP_FAILED
    assert result.release is None
    assert "different agent" in (result.error or "")


def test_release_row_without_agent_target_id_is_lookup_failed(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _wire(
        monkeypatch,
        {("org-1", "agent-1#PROD"): _pointer()},
        {"rel-1": {"releaseId": "rel-1", "orgId": "org-1"}},
    )

    result = resolve_release("org-1", "agent-1", "PROD")

    assert result.status == ReleaseResolutionStatus.LOOKUP_FAILED


def test_canary_candidate_cut_for_another_agent_is_lookup_failed(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    canary = {"candidateReleaseId": "rel-cand", "percentBasisPoints": 10000, "salt": "s"}
    _wire(
        monkeypatch,
        {("org-1", "agent-1#PROD"): _pointer("rel-stable", canary=canary)},
        {
            "rel-stable": {"releaseId": "rel-stable", "orgId": "org-1", "agentTargetId": "agent-1"},
            "rel-cand": {"releaseId": "rel-cand", "orgId": "org-1", "agentTargetId": "agent-2"},
        },
    )

    result = resolve_release("org-1", "agent-1", "PROD", stickiness_key="orch-1")

    assert result.status == ReleaseResolutionStatus.LOOKUP_FAILED
    assert result.arm == "stable"
    assert "different agent" in (result.error or "")


def test_seed_pointer_under_the_friendly_name_resolves_the_release_cut_for_the_record_id(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """The seeder writes the sentinel pointer under the record id and under the
    friendly name but the release under the record id only (seed_release.py),
    so the seed scope is exempt from the belongs-to-agent comparison."""
    _wire(
        monkeypatch,
        {(SEED_ORG, "demo-echo-agent#PROD"): {
            "orgId": SEED_ORG,
            "agentTargetId_environment": "demo-echo-agent#PROD",
            "releaseId": "rel-seed",
        }},
        {"rel-seed": {"releaseId": "rel-seed", "orgId": SEED_ORG, "agentTargetId": "rec-echo"}},
    )

    result = resolve_release("org-1", "demo-echo-agent", "PROD", agent_org_id=SEED_ORG)

    assert result.status == ReleaseResolutionStatus.RESOLVED
    assert result.scope == "seed"
