"""Tests for governance enforcement-mode resolution in hierarchy.py.

Covers the SSM-backed ``_resolve_enforcement_mode`` helper and its wiring
into ``GovernanceState.enforcement_mode`` via ``load_governance_state``.
The parameter path (``/citadel/governance/enforce/{ENVIRONMENT}``) mirrors
the TypeScript reader in ``backend/src/utils/governance-flag.ts`` so both
runtimes observe one persisted control surface.
"""
from __future__ import annotations

import logging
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

from arbiter.governance import hierarchy  # noqa: E402
from arbiter.governance.hierarchy import (  # noqa: E402
    load_governance_state,
    __reset_hierarchy_cache_for_test,
    __reset_mode_cache_for_test,
)


@pytest.fixture(autouse=True)
def _reset_caches() -> None:
    __reset_hierarchy_cache_for_test()
    __reset_mode_cache_for_test()
    yield
    __reset_hierarchy_cache_for_test()
    __reset_mode_cache_for_test()


def _install_fake_ssm(monkeypatch: pytest.MonkeyPatch, value: str | None) -> MagicMock:
    """Patch boto3.client('ssm') to return ``value`` for the enforce-mode
    GetParameter call. The sibling effective_at parameter (also read by
    load_governance_state -> _resolve_effective_at) is answered with an
    empty value so it never affects these enforcement-mode-focused
    assertions; effective_at has its own dedicated test module
    (test_hierarchy_effective_at.py).
    """
    fake_client = MagicMock()

    def _get_parameter(Name: str, **_kw: Any) -> Any:
        if Name.startswith("/citadel/governance/effective_at/"):
            return {"Parameter": {"Value": ""}}
        if value is None:
            raise Exception("ParameterNotFound (simulated)")
        return {"Parameter": {"Value": value}}

    fake_client.get_parameter.side_effect = _get_parameter

    def _client(service_name: str, *a: Any, **kw: Any) -> Any:
        assert service_name == "ssm"
        return fake_client

    monkeypatch.setattr(hierarchy.boto3, "client", _client)
    return fake_client


def _enforce_calls(fake_client: MagicMock) -> list[Any]:
    """Filter the fake client's recorded calls to just the enforce-mode
    parameter, so effective_at's sibling call (added alongside this test
    module) never perturbs these mode-focused call-count assertions."""
    return [
        call
        for call in fake_client.get_parameter.call_args_list
        if call.kwargs.get("Name", "").startswith("/citadel/governance/enforce/")
    ]


def _stub_ddb_empty(monkeypatch: pytest.MonkeyPatch) -> None:
    """All four tables configured and empty -> loaders return empty lists fast.

    The variables are set (not removed) because an unset one is a policy defect
    that emits ``GovernancePolicyInvalid`` (and refuses dispatch in strict); these
    tests count the metric calls of the mode resolver only.
    """
    for name in (
        "AUTHORITY_UNITS_TABLE",
        "COMPOSITION_CONTRACTS_TABLE",
        "CASE_LAW_TABLE",
        "CONSTITUTIONAL_LAYERS_TABLE",
    ):
        monkeypatch.setenv(name, f"{name.lower()}-test")
    monkeypatch.setattr(hierarchy, "_scan_table_by_env", lambda _env_var: [])


# ---------------------------------------------------------------------------
# ENVIRONMENT unset -> no SSM call at all, fail closed to 'strict'
# ---------------------------------------------------------------------------


def test_no_environment_var_skips_ssm_and_fails_closed_to_strict(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.delenv("ENVIRONMENT", raising=False)
    _stub_ddb_empty(monkeypatch)

    cw_mock = MagicMock()

    def _only_allow_cloudwatch(service_name: str, *a: Any, **kw: Any) -> Any:
        if service_name == "cloudwatch":
            return cw_mock
        raise AssertionError(f"boto3.client({service_name!r}) must not be called when ENVIRONMENT is unset")

    monkeypatch.setattr(hierarchy.boto3, "client", _only_allow_cloudwatch)

    state = load_governance_state()

    assert state.enforcement_mode == "strict"


# ---------------------------------------------------------------------------
# Valid SSM values map through unchanged
# ---------------------------------------------------------------------------


@pytest.mark.parametrize("mode", ["permissive", "shadow", "strict"])
def test_valid_ssm_value_is_used_directly(
    monkeypatch: pytest.MonkeyPatch, mode: str
) -> None:
    monkeypatch.setenv("ENVIRONMENT", "test-env")
    _stub_ddb_empty(monkeypatch)
    fake_client = _install_fake_ssm(monkeypatch, mode)

    state = load_governance_state()

    assert state.enforcement_mode == mode
    assert len(_enforce_calls(fake_client)) == 1


# ---------------------------------------------------------------------------
# Invalid / unresolvable values with no last-known-good fail closed to strict
# ---------------------------------------------------------------------------


def test_invalid_ssm_value_without_last_known_good_fails_closed_to_strict(
    monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    monkeypatch.setenv("ENVIRONMENT", "test-env")
    _stub_ddb_empty(monkeypatch)
    _install_fake_ssm(monkeypatch, "not-a-real-mode")

    with caplog.at_level(logging.WARNING, logger=hierarchy.logger.name):
        state = load_governance_state()

    assert state.enforcement_mode == "strict"
    assert any(
        "unresolvable" in r.getMessage().lower() for r in caplog.records
    )


def test_ssm_failure_without_last_known_good_fails_closed_to_strict(
    monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    monkeypatch.setenv("ENVIRONMENT", "test-env")
    _stub_ddb_empty(monkeypatch)
    _install_fake_ssm(monkeypatch, None)  # raises inside get_parameter

    with caplog.at_level(logging.WARNING, logger=hierarchy.logger.name):
        state = load_governance_state()

    assert state.enforcement_mode == "strict"
    assert any(
        "failed to resolve" in r.getMessage().lower() for r in caplog.records
    )


# ---------------------------------------------------------------------------
# Visibility: a defaulted mode must be distinguishable from a configured one
# (mirrors backend/src/utils/governance-flag.ts's "GovernanceFlagDefaulted"
# EMF signal — see governance-flag.test.ts's equivalent assertions).
# ---------------------------------------------------------------------------


def test_ssm_failure_emits_a_governance_flag_defaulted_signal(
    monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    monkeypatch.setenv("ENVIRONMENT", "test-env")
    _stub_ddb_empty(monkeypatch)
    _install_fake_ssm(monkeypatch, None)  # raises inside get_parameter

    with caplog.at_level(logging.WARNING, logger=hierarchy.logger.name):
        load_governance_state()

    defaulted_records = [
        r for r in caplog.records if getattr(r, "governance_flag_defaulted", None)
    ]
    assert len(defaulted_records) >= 1
    assert defaulted_records[0].governance_flag_defaulted_reason == "ssm_error"


def test_invalid_value_emits_a_governance_flag_defaulted_signal(
    monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    monkeypatch.setenv("ENVIRONMENT", "test-env")
    _stub_ddb_empty(monkeypatch)
    _install_fake_ssm(monkeypatch, "not-a-real-mode")

    with caplog.at_level(logging.WARNING, logger=hierarchy.logger.name):
        load_governance_state()

    defaulted_records = [
        r for r in caplog.records if getattr(r, "governance_flag_defaulted", None)
    ]
    assert len(defaulted_records) >= 1
    assert defaulted_records[0].governance_flag_defaulted_reason == "invalid_value"


def test_valid_value_does_not_emit_the_defaulted_signal(
    monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    monkeypatch.setenv("ENVIRONMENT", "test-env")
    _stub_ddb_empty(monkeypatch)
    _install_fake_ssm(monkeypatch, "strict")

    with caplog.at_level(logging.WARNING, logger=hierarchy.logger.name):
        load_governance_state()

    defaulted_records = [
        r for r in caplog.records if getattr(r, "governance_flag_defaulted", None)
    ]
    assert defaulted_records == []


# ---------------------------------------------------------------------------
# Cross-runtime contract: Python's default MUST equal TS's default. A future
# edit that lets the two runtimes diverge on the fallback literal must fail
# a test, not just a code review — see the assessment's recommendation that
# both readers draw from the shared three-literal contract and are
# deliberately THE SAME (not differentiated) on the default value.
# ---------------------------------------------------------------------------


def _ts_reader_source() -> str:
    path = os.path.join(_PROJECT_ROOT, "backend", "src", "utils", "governance-flag.ts")
    with open(path, encoding="utf-8") as fh:
        return fh.read()


def _ts_const(source: str, name: str) -> str:
    """Return the literal assigned to ``export const <name>`` in the TS reader."""
    import re

    match = re.search(
        r"export const " + re.escape(name) + r"(?::[^=]+)?\s*=\s*(\"[^\"]*\"|\d+)\s*;",
        source,
    )
    assert match, f"{name} not found in governance-flag.ts"
    return match.group(1).strip('"')


def test_default_enforcement_mode_is_strict_matching_ts_reader() -> None:
    """Mirrors backend/src/utils/governance-flag.ts's
    `DEFAULT_ENFORCEMENT_MODE` constant, read from the TS source itself so
    the two runtimes cannot drift: both fail closed to 'strict'.
    """
    ts = _ts_reader_source()
    assert hierarchy._DEFAULT_ENFORCEMENT_MODE == "strict"
    assert hierarchy._DEFAULT_ENFORCEMENT_MODE in hierarchy._VALID_ENFORCEMENT_MODES
    assert _ts_const(ts, "DEFAULT_ENFORCEMENT_MODE") == hierarchy._DEFAULT_ENFORCEMENT_MODE


def test_failure_ttl_and_metric_identity_match_ts_reader() -> None:
    """The 30 s failure TTL, metric name, namespace and unresolved-cutoff
    sentinel are the same literals on both sides (one alarm covers both)."""
    from arbiter.governance.grandfathering import EFFECTIVE_AT_UNRESOLVED

    ts = _ts_reader_source()
    assert int(_ts_const(ts, "FAILURE_RETRY_TTL_SECONDS")) == hierarchy._MODE_FAILURE_RETRY_TTL_SECONDS
    assert _ts_const(ts, "GOVERNANCE_MODE_UNRESOLVED_METRIC") == hierarchy._METRIC_UNRESOLVED
    assert _ts_const(ts, "GOVERNANCE_METRIC_NAMESPACE") == hierarchy._METRIC_NAMESPACE
    with open(
        os.path.join(_PROJECT_ROOT, "backend", "src", "utils", "is-grandfathered.ts"),
        encoding="utf-8",
    ) as fh:
        assert _ts_const(fh.read(), "EFFECTIVE_AT_UNRESOLVED") == EFFECTIVE_AT_UNRESOLVED


# ---------------------------------------------------------------------------
# Caching: second call within TTL does not re-query SSM
# ---------------------------------------------------------------------------


def test_mode_is_cached_within_ttl(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("ENVIRONMENT", "test-env")
    _stub_ddb_empty(monkeypatch)
    fake_client = _install_fake_ssm(monkeypatch, "strict")

    load_governance_state()
    load_governance_state()  # cache hit on both DDB state and mode

    assert len(_enforce_calls(fake_client)) == 1


def test_explicit_force_reload_also_refreshes_mode(monkeypatch: pytest.MonkeyPatch) -> None:
    """force_reload=True is an explicit request for fresh everything,
    including the enforcement mode — not just the four DDB tables."""
    monkeypatch.setenv("ENVIRONMENT", "test-env")
    _stub_ddb_empty(monkeypatch)
    fake_client = _install_fake_ssm(monkeypatch, "strict")

    load_governance_state(force_reload=True)
    load_governance_state(force_reload=True)

    assert len(_enforce_calls(fake_client)) == 2


def test_force_reload_refreshes_mode_after_ttl(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("ENVIRONMENT", "test-env")
    _stub_ddb_empty(monkeypatch)
    fake_client = _install_fake_ssm(monkeypatch, "strict")

    fake_now = [1000.0]
    monkeypatch.setattr(hierarchy.time, "time", lambda: fake_now[0])

    load_governance_state()
    assert len(_enforce_calls(fake_client)) == 1

    fake_now[0] = 1000.0 + hierarchy._MODE_CACHE_TTL_SECONDS + 1
    load_governance_state(force_reload=True)
    assert len(_enforce_calls(fake_client)) == 2


# ---------------------------------------------------------------------------
# ENVIRONMENT unset -> warning logged + CloudWatch metric emitted (once)
# ---------------------------------------------------------------------------


def test_unset_environment_logs_warning_and_returns_strict(
    monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    """When ENVIRONMENT is not set the resolver must return 'strict' AND log
    a WARNING containing the exact message prescribed by the ticket."""
    monkeypatch.delenv("ENVIRONMENT", raising=False)
    _stub_ddb_empty(monkeypatch)

    cw_mock = MagicMock()
    monkeypatch.setattr(
        hierarchy.boto3, "client",
        lambda svc, *a, **kw: cw_mock if svc == "cloudwatch" else (_ for _ in ()).throw(
            AssertionError(f"unexpected boto3.client({svc!r})")
        ),
    )

    with caplog.at_level(logging.WARNING, logger=hierarchy.logger.name):
        state = load_governance_state()

    assert state.enforcement_mode == "strict"
    assert any(
        "governance enforcement mode resolved fail-closed to strict: ENVIRONMENT not set"
        in r.getMessage()
        for r in caplog.records
    )


def test_unset_environment_emits_cloudwatch_metric(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """The resolver must emit GovernanceModeUnresolved=1 (Reason=
    environment_unset) to Citadel/Workflows when ENVIRONMENT is unset."""
    monkeypatch.delenv("ENVIRONMENT", raising=False)
    _stub_ddb_empty(monkeypatch)

    cw_mock = MagicMock()
    monkeypatch.setattr(
        hierarchy.boto3, "client",
        lambda svc, *a, **kw: cw_mock,
    )

    load_governance_state()

    cw_mock.put_metric_data.assert_called_once()
    call_kwargs = cw_mock.put_metric_data.call_args.kwargs
    assert call_kwargs["Namespace"] == "Citadel/Workflows"
    assert call_kwargs["MetricData"][0]["MetricName"] == "GovernanceModeUnresolved"
    assert call_kwargs["MetricData"][0]["Value"] == 1
    assert call_kwargs["MetricData"][0]["Dimensions"] == [
        {"Name": "Reason", "Value": "environment_unset"}
    ]


def test_unset_environment_warning_fires_only_once(
    monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    """The once-per-cold-start guard must suppress duplicate warnings."""
    monkeypatch.delenv("ENVIRONMENT", raising=False)
    _stub_ddb_empty(monkeypatch)

    cw_mock = MagicMock()
    monkeypatch.setattr(
        hierarchy.boto3, "client",
        lambda svc, *a, **kw: cw_mock,
    )

    with caplog.at_level(logging.WARNING, logger=hierarchy.logger.name):
        load_governance_state()
        load_governance_state()  # second call within same process

    warning_hits = [
        r for r in caplog.records
        if "ENVIRONMENT not set" in r.getMessage()
    ]
    assert len(warning_hits) == 1
    assert cw_mock.put_metric_data.call_count == 1


def test_unset_environment_metric_failure_does_not_block_fallback(
    monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    """If CloudWatch put_metric_data raises, the resolver must still return
    strict without propagating the exception."""
    monkeypatch.delenv("ENVIRONMENT", raising=False)
    _stub_ddb_empty(monkeypatch)

    cw_mock = MagicMock()
    cw_mock.put_metric_data.side_effect = Exception("CW unavailable")
    monkeypatch.setattr(
        hierarchy.boto3, "client",
        lambda svc, *a, **kw: cw_mock,
    )

    with caplog.at_level(logging.WARNING, logger=hierarchy.logger.name):
        state = load_governance_state()

    assert state.enforcement_mode == "strict"
    assert any(
        "ENVIRONMENT not set" in r.getMessage() for r in caplog.records
    )

# ---------------------------------------------------------------------------
# Fail-closed resolution: unresolvable mode -> last-known-good, else 'strict'
# ---------------------------------------------------------------------------

from botocore.exceptions import ClientError  # noqa: E402

from arbiter.governance import grandfathering  # noqa: E402


class _Ssm:
    """Switchable fake SSM + CloudWatch pair.

    ``enforce`` / ``effective_at`` hold the value to return, or an
    Exception instance to raise.
    """

    def __init__(self, enforce: Any = "strict", effective_at: Any = "") -> None:
        self.enforce = enforce
        self.effective_at = effective_at
        self.ssm = MagicMock()
        self.cw = MagicMock()
        self.ssm.get_parameter.side_effect = self._get_parameter

    def _get_parameter(self, Name: str, **_kw: Any) -> Any:
        v = self.enforce if "/enforce/" in Name else self.effective_at
        if isinstance(v, Exception):
            raise v
        return {"Parameter": {"Value": v}}

    def enforce_calls(self) -> int:
        return len(_enforce_calls(self.ssm))

    def effective_at_calls(self) -> int:
        return len(
            [
                c
                for c in self.ssm.get_parameter.call_args_list
                if "/effective_at/" in c.kwargs.get("Name", "")
            ]
        )

    def unresolved_reasons(self) -> list[str]:
        out = []
        for call in self.cw.put_metric_data.call_args_list:
            for md in call.kwargs["MetricData"]:
                if md["MetricName"] == "GovernanceModeUnresolved":
                    assert call.kwargs["Namespace"] == "Citadel/Workflows"
                    out.append(md["Dimensions"][0]["Value"])
        return out


def _wire(monkeypatch: pytest.MonkeyPatch, fake: _Ssm, now: list[float]) -> None:
    monkeypatch.setenv("ENVIRONMENT", "test-env")
    _stub_ddb_empty(monkeypatch)
    monkeypatch.setattr(
        hierarchy.boto3, "client",
        lambda svc, *a, **kw: fake.ssm if svc == "ssm" else fake.cw,
    )
    monkeypatch.setattr(hierarchy.time, "time", lambda: now[0])


def _param_not_found() -> ClientError:
    return ClientError(
        {"Error": {"Code": "ParameterNotFound", "Message": "nope"}}, "GetParameter"
    )


def _throttled() -> ClientError:
    return ClientError(
        {"Error": {"Code": "ThrottlingException", "Message": "slow down"}},
        "GetParameter",
    )


def test_failure_retry_ttl_is_thirty_seconds() -> None:
    assert hierarchy._MODE_FAILURE_RETRY_TTL_SECONDS == 30


def test_default_enforcement_mode_fails_closed_to_strict() -> None:
    assert hierarchy._DEFAULT_ENFORCEMENT_MODE == "strict"
    assert hierarchy.GovernanceState().enforcement_mode == "strict"


def test_ssm_error_with_last_known_good_keeps_good_value_and_emits_metric(
    monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    fake, now = _Ssm(enforce="permissive"), [1000.0]
    _wire(monkeypatch, fake, now)
    assert hierarchy._resolve_enforcement_mode() == "permissive"

    fake.enforce = _throttled()
    now[0] += hierarchy._MODE_CACHE_TTL_SECONDS + 1
    with caplog.at_level(logging.WARNING, logger=hierarchy.logger.name):
        assert hierarchy._resolve_enforcement_mode() == "permissive"

    assert fake.unresolved_reasons() == ["ssm_error"]
    assert any(r.levelno == logging.WARNING for r in caplog.records)


def test_ssm_error_with_last_known_good_retries_after_failure_ttl(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    fake, now = _Ssm(enforce="permissive"), [1000.0]
    _wire(monkeypatch, fake, now)
    hierarchy._resolve_enforcement_mode()
    fake.enforce = _throttled()
    now[0] += hierarchy._MODE_CACHE_TTL_SECONDS + 1
    assert hierarchy._resolve_enforcement_mode() == "permissive"
    calls_after_failure = fake.enforce_calls()

    now[0] += 29  # inside the 30 s failure TTL: no new SSM call
    assert hierarchy._resolve_enforcement_mode() == "permissive"
    assert fake.enforce_calls() == calls_after_failure

    fake.enforce = "strict"  # SSM recovered
    now[0] += 2  # 31 s after the failure: retry, and pick up the new value
    assert hierarchy._resolve_enforcement_mode() == "strict"
    assert fake.enforce_calls() == calls_after_failure + 1


def test_failure_is_not_cached_for_the_full_success_ttl(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Through load_governance_state: the state cache must not pin a
    degraded resolution for 300 s either."""
    fake, now = _Ssm(enforce="shadow"), [1000.0]
    _wire(monkeypatch, fake, now)
    assert load_governance_state().enforcement_mode == "shadow"
    fake.enforce = _throttled()
    now[0] += hierarchy.CACHE_TTL_SECONDS + 1
    assert load_governance_state().enforcement_mode == "shadow"  # last-known-good

    fake.enforce = "permissive"
    now[0] += 31
    assert load_governance_state().enforcement_mode == "permissive"


def test_invalid_value_with_last_known_good_keeps_good_value(
    monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    fake, now = _Ssm(enforce="permissive"), [1000.0]
    _wire(monkeypatch, fake, now)
    hierarchy._resolve_enforcement_mode()
    fake.enforce = "garbage"
    now[0] += hierarchy._MODE_CACHE_TTL_SECONDS + 1
    with caplog.at_level(logging.WARNING, logger=hierarchy.logger.name):
        assert hierarchy._resolve_enforcement_mode() == "permissive"
    assert fake.unresolved_reasons() == ["invalid_value"]


def test_ssm_error_without_last_known_good_returns_strict_and_retries_after_30s(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    fake, now = _Ssm(enforce=_throttled()), [1000.0]
    _wire(monkeypatch, fake, now)
    assert hierarchy._resolve_enforcement_mode() == "strict"
    assert fake.unresolved_reasons() == ["ssm_error"]
    assert fake.enforce_calls() == 1

    now[0] += 10
    assert hierarchy._resolve_enforcement_mode() == "strict"
    assert fake.enforce_calls() == 1  # inside the failure TTL

    fake.enforce = "permissive"
    now[0] += 21
    assert hierarchy._resolve_enforcement_mode() == "permissive"
    assert fake.enforce_calls() == 2


def test_invalid_value_without_last_known_good_returns_strict_with_metric(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    fake, now = _Ssm(enforce="nonsense"), [1000.0]
    _wire(monkeypatch, fake, now)
    assert hierarchy._resolve_enforcement_mode() == "strict"
    assert fake.unresolved_reasons() == ["invalid_value"]


def test_successful_read_is_cached_for_the_full_ttl(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    fake, now = _Ssm(enforce="permissive"), [1000.0]
    _wire(monkeypatch, fake, now)
    hierarchy._resolve_enforcement_mode()
    now[0] += hierarchy._MODE_CACHE_TTL_SECONDS - 1
    hierarchy._resolve_enforcement_mode()
    assert fake.enforce_calls() == 1
    assert fake.unresolved_reasons() == []


# -- effective_at ----------------------------------------------------------


@pytest.mark.parametrize("value", ["__EMPTY__", ""])
def test_effective_at_seeded_empty_resolves_to_none(
    monkeypatch: pytest.MonkeyPatch, value: str
) -> None:
    fake, now = _Ssm(effective_at=value), [1000.0]
    _wire(monkeypatch, fake, now)
    assert hierarchy._resolve_effective_at() is None
    assert fake.unresolved_reasons() == []


def test_effective_at_parameter_not_found_resolves_to_none(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    fake, now = _Ssm(effective_at=_param_not_found()), [1000.0]
    _wire(monkeypatch, fake, now)
    assert hierarchy._resolve_effective_at() is None
    assert fake.unresolved_reasons() == []


def test_effective_at_transport_error_without_last_known_good_is_sentinel(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    fake, now = _Ssm(effective_at=_throttled()), [1000.0]
    _wire(monkeypatch, fake, now)
    assert hierarchy._resolve_effective_at() == hierarchy.EFFECTIVE_AT_UNRESOLVED
    assert hierarchy.EFFECTIVE_AT_UNRESOLVED is grandfathering.EFFECTIVE_AT_UNRESOLVED
    assert fake.unresolved_reasons() == ["ssm_error"]


def test_effective_at_invalid_value_without_last_known_good_is_sentinel(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    fake, now = _Ssm(effective_at="not-a-date"), [1000.0]
    _wire(monkeypatch, fake, now)
    assert hierarchy._resolve_effective_at() == hierarchy.EFFECTIVE_AT_UNRESOLVED
    assert fake.unresolved_reasons() == ["invalid_value"]


def test_effective_at_transport_error_with_last_known_good_keeps_it_and_retries(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    fake, now = _Ssm(effective_at="2026-05-15T00:00:00Z"), [1000.0]
    _wire(monkeypatch, fake, now)
    assert hierarchy._resolve_effective_at() == "2026-05-15T00:00:00Z"
    fake.effective_at = _throttled()
    now[0] += hierarchy._EFFECTIVE_AT_CACHE_TTL_SECONDS + 1
    assert hierarchy._resolve_effective_at() == "2026-05-15T00:00:00Z"
    calls = fake.effective_at_calls()

    now[0] += 10
    assert hierarchy._resolve_effective_at() == "2026-05-15T00:00:00Z"
    assert fake.effective_at_calls() == calls

    fake.effective_at = "2026-06-01T00:00:00Z"
    now[0] += 21
    assert hierarchy._resolve_effective_at() == "2026-06-01T00:00:00Z"


def test_effective_at_last_known_good_none_is_preserved_on_transport_error(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    fake, now = _Ssm(effective_at="__EMPTY__"), [1000.0]
    _wire(monkeypatch, fake, now)
    assert hierarchy._resolve_effective_at() is None
    fake.effective_at = _throttled()
    now[0] += hierarchy._EFFECTIVE_AT_CACHE_TTL_SECONDS + 1
    assert hierarchy._resolve_effective_at() is None


# -- grandfathering --------------------------------------------------------


def test_grandfathering_with_unresolved_sentinel_is_not_grandfathered() -> None:
    sentinel = grandfathering.EFFECTIVE_AT_UNRESOLVED
    assert grandfathering.is_grandfathered_pure("2020-01-01T00:00:00Z", sentinel) is False
    assert grandfathering.is_grandfathered_pure(None, sentinel) is False


def test_grandfathering_with_none_cutoff_keeps_grandfathering_everyone() -> None:
    assert grandfathering.is_grandfathered_pure("2030-01-01T00:00:00Z", None) is True
