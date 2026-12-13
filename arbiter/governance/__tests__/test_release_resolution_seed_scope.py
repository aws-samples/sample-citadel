"""Seed-scope fallback of the release resolution (CIT-744).

A dispatching organisation that has no pointer for an agent falls back to the
all-organisations scope, but only for an agent whose canonical row carries the
all-organisations sentinel as its orgId. Nothing else falls back, and the
organisation's own pointer always wins.
"""
from __future__ import annotations

import os
import sys
from typing import Any

import pytest

_PROJECT_ROOT = os.path.abspath(
    os.path.join(os.path.dirname(__file__), "..", "..", "..")
)
if _PROJECT_ROOT not in sys.path:
    sys.path.insert(0, _PROJECT_ROOT)

from arbiter.governance import release_resolution as rr  # noqa: E402
from arbiter.governance.release_resolution import (  # noqa: E402
    SEED_SCOPE_ORG_ID,
    ReleaseResolutionStatus,
    resolve_release,
    __reset_clients_for_test,
)

ALL_ORGS = "All Organizations"
ENV = "DEV"
AGENT = "rec-0001"


class _Table:
    def __init__(self, rows):
        self._rows = rows
        self.gets: list[dict] = []

    def get_item(self, Key):
        self.gets.append(dict(Key))
        key = tuple(Key[k] for k in sorted(Key))
        return {"Item": self._rows[key]} if key in self._rows else {}


class _Resource:
    def __init__(self, tables):
        self._tables = {name: _Table(rows) for name, rows in tables.items()}

    def Table(self, name):
        return self._tables[name]


def _pointer(org, release_id, target=AGENT, env=ENV, **extra):
    row = {
        "orgId": org,
        "agentTargetId_environment": f"{target}#{env}",
        "releaseId": release_id,
    }
    row.update(extra)
    return (f"{target}#{env}", org), row


def _release(release_id, org):
    return (release_id,), {"releaseId": release_id, "orgId": org, "agentTargetId": AGENT}


@pytest.fixture(autouse=True)
def _env(monkeypatch):
    __reset_clients_for_test()
    monkeypatch.setenv("ENVIRONMENT_RELEASE_POINTERS_TABLE", "pointers")
    monkeypatch.setenv("AGENT_RELEASES_TABLE", "releases")
    yield
    __reset_clients_for_test()


def _install(monkeypatch, pointers, releases) -> _Resource:
    resource = _Resource({
        "pointers": dict(pointers),
        "releases": dict(releases),
    })
    monkeypatch.setattr(rr, "_get_resource", lambda: resource)
    return resource


def _resolve(**kwargs: Any):
    return resolve_release(
        org_id=kwargs.pop("org_id", "org-a"),
        agent_target_id=kwargs.pop("agent_target_id", AGENT),
        environment=ENV,
        **kwargs,
    )


def test_the_seed_scope_is_the_all_organisations_sentinel():
    assert SEED_SCOPE_ORG_ID == ALL_ORGS


def test_the_seed_scope_matches_the_tenant_guard_sentinel():
    from arbiter.common.tenant_guard import ALL_ORGS as GUARD_ALL_ORGS

    assert SEED_SCOPE_ORG_ID == GUARD_ALL_ORGS


class TestFallbackToTheSeedScope:
    def test_an_agent_with_the_sentinel_org_and_no_org_pointer_resolves_the_seed_pointer(
        self, monkeypatch,
    ):
        _install(monkeypatch, [_pointer(ALL_ORGS, "rel-seed")],
                 [_release("rel-seed", ALL_ORGS)])

        result = _resolve(agent_org_id=ALL_ORGS)

        assert result.status == ReleaseResolutionStatus.RESOLVED
        assert result.resolved_release_id == "rel-seed"
        assert result.scope == "seed"

    def test_the_organisations_own_pointer_wins_over_the_seed_pointer(
        self, monkeypatch,
    ):
        _install(
            monkeypatch,
            [_pointer("org-a", "rel-own"), _pointer(ALL_ORGS, "rel-seed")],
            [_release("rel-own", "org-a"), _release("rel-seed", ALL_ORGS)],
        )

        result = _resolve(agent_org_id=ALL_ORGS)

        assert result.status == ReleaseResolutionStatus.RESOLVED
        assert result.resolved_release_id == "rel-own"
        assert result.scope == "org"

    def test_the_seed_pointer_is_not_read_when_the_organisation_has_its_own(
        self, monkeypatch,
    ):
        resource = _install(
            monkeypatch,
            [_pointer("org-a", "rel-own"), _pointer(ALL_ORGS, "rel-seed")],
            [_release("rel-own", "org-a")],
        )

        _resolve(agent_org_id=ALL_ORGS)

        assert [g["orgId"] for g in resource.Table("pointers").gets] == ["org-a"]

    @pytest.mark.parametrize("agent_org", ["org-a", "org-b", "", None, "all organizations"])
    def test_an_agent_without_the_sentinel_org_never_falls_back(
        self, monkeypatch, agent_org,
    ):
        _install(monkeypatch, [_pointer(ALL_ORGS, "rel-seed")],
                 [_release("rel-seed", ALL_ORGS)])

        result = _resolve(agent_org_id=agent_org)

        assert result.status == ReleaseResolutionStatus.NO_POINTER

    def test_a_caller_that_names_no_agent_org_never_falls_back(self, monkeypatch):
        _install(monkeypatch, [_pointer(ALL_ORGS, "rel-seed")],
                 [_release("rel-seed", ALL_ORGS)])

        assert _resolve().status == ReleaseResolutionStatus.NO_POINTER

    def test_a_seed_pointer_for_another_agent_does_not_resolve(self, monkeypatch):
        _install(monkeypatch, [_pointer(ALL_ORGS, "rel-seed", target="rec-other")],
                 [_release("rel-seed", ALL_ORGS)])

        result = _resolve(agent_org_id=ALL_ORGS)

        assert result.status == ReleaseResolutionStatus.NO_POINTER

    def test_a_seed_pointer_of_another_environment_does_not_resolve(self, monkeypatch):
        _install(monkeypatch, [_pointer(ALL_ORGS, "rel-seed", env="PROD")],
                 [_release("rel-seed", ALL_ORGS)])

        assert _resolve(agent_org_id=ALL_ORGS).status == (
            ReleaseResolutionStatus.NO_POINTER
        )

    def test_no_pointer_anywhere_stays_no_pointer(self, monkeypatch):
        _install(monkeypatch, [], [])

        result = _resolve(agent_org_id=ALL_ORGS)

        assert result.status == ReleaseResolutionStatus.NO_POINTER

    def test_a_failed_org_lookup_does_not_fall_back(self, monkeypatch):
        resource = _install(monkeypatch, [_pointer(ALL_ORGS, "rel-seed")],
                            [_release("rel-seed", ALL_ORGS)])

        def boom(Key):
            raise RuntimeError("throttled")

        resource.Table("pointers").get_item = boom

        result = _resolve(agent_org_id=ALL_ORGS)

        assert result.status == ReleaseResolutionStatus.LOOKUP_FAILED

    def test_a_dangling_seed_pointer_is_a_lookup_failure(self, monkeypatch):
        _install(monkeypatch, [_pointer(ALL_ORGS, "rel-gone")], [])

        result = _resolve(agent_org_id=ALL_ORGS)

        assert result.status == ReleaseResolutionStatus.LOOKUP_FAILED

    def test_a_seed_pointer_whose_release_is_not_in_the_seed_scope_is_a_lookup_failure(
        self, monkeypatch,
    ):
        _install(monkeypatch, [_pointer(ALL_ORGS, "rel-x")],
                 [_release("rel-x", "org-evil")])

        result = _resolve(agent_org_id=ALL_ORGS)

        assert result.status == ReleaseResolutionStatus.LOOKUP_FAILED
        assert "all-organisations" in (result.error or "")

    def test_a_dispatch_from_the_seed_scope_itself_reads_the_scope_once(
        self, monkeypatch,
    ):
        resource = _install(monkeypatch, [_pointer(ALL_ORGS, "rel-seed")],
                            [_release("rel-seed", ALL_ORGS)])

        result = _resolve(org_id=ALL_ORGS, agent_org_id=ALL_ORGS)

        assert result.status == ReleaseResolutionStatus.RESOLVED
        assert len(resource.Table("pointers").gets) == 1

    def test_the_canary_state_of_a_seed_pointer_is_not_used(self, monkeypatch):
        # The seeder writes no canary; a canary on the seed scope resolves stable.
        canary = {
            "candidateReleaseId": "rel-candidate", "percentBasisPoints": 10000,
            "salt": "s", "stickiness": "conversation",
        }
        _install(
            monkeypatch,
            [_pointer(ALL_ORGS, "rel-seed", canary=canary)],
            [_release("rel-seed", ALL_ORGS), _release("rel-candidate", ALL_ORGS)],
        )

        result = _resolve(agent_org_id=ALL_ORGS, stickiness_key="k")

        assert result.status == ReleaseResolutionStatus.RESOLVED
        assert result.resolved_release_id == "rel-seed"
        assert result.arm == "stable"

    def test_a_table_that_is_not_provisioned_makes_no_calls(self, monkeypatch):
        monkeypatch.delenv("AGENT_RELEASES_TABLE")
        called = []
        monkeypatch.setattr(rr, "_get_resource", lambda: called.append(1))

        result = _resolve(agent_org_id=ALL_ORGS)

        assert result.status == ReleaseResolutionStatus.NO_POINTER
        assert called == []
