"""CIT-762: under strict data locality an unlisted region refuses the bootstrap fallback.

Vote (2026-12-10, architect, security-architect, coder): option A. When the
resolver rejects every candidate under ``strict`` in a region the prefix table
does not list (``us-gov-*``, ``cn-*``, anything else), it raises
``StrictLocalityUnavailableError`` and counts ``StrictLocalityRefusal``; it
never returns the caller's ``global.`` bootstrap id. Listed regions and the
other modes behave as they did at the parent commit.
"""
import json
import os

import pytest
from hypothesis import given, settings
from hypothesis import strategies as st

import common.region as region_mod
from common.model_resolver import resolve_model
from common.model_types import (
    CatalogEntry,
    InvocationMode,
    LocalityMode,
    Modality,
    ModelConfig,
    ModelStatus,
    ResolutionSource,
    SlotRequirements,
)

with open(
    os.path.join(os.path.dirname(__file__), "region-prefix-cases.json"),
    encoding="utf-8",
) as _cases_file:
    _CASES = json.load(_cases_file)["cases"]
_UNLISTED = [c["region"] for c in _CASES if c["prefix"] is None]
_LISTED = [c["region"] for c in _CASES if c["prefix"] is not None]
_BOOTSTRAP = "global.provider.base"


def _entry(profiles):
    return CatalogEntry(
        model_key="m", provider="provider", base_model_id="provider.base",
        status=ModelStatus.ENABLED, modality=Modality.TEXT,
        invocation_mode=InvocationMode.CONVERSE, supports_tools=True,
        supports_system_prompt=True, supports_streaming=True,
        region_profiles=profiles,
    )


def _resolve(region, mode, *, key="m", catalog=None):
    config = ModelConfig(global_default_key=key, locality_mode=mode)
    if catalog is None:
        catalog = {"m": _entry({"us": "us.provider.base", "global": "global.provider.base"})}
    return resolve_model("s", SlotRequirements(), config, catalog, region, _BOOTSTRAP)


def _refusal_metrics(capsys):
    lines = [json.loads(x) for x in capsys.readouterr().out.splitlines() if x.startswith("{")]
    return [m for m in lines if m.get(region_mod.STRICT_REFUSAL_METRIC) == 1]


@pytest.mark.parametrize("region", _UNLISTED)
def test_strict_unlisted_region_refuses_instead_of_returning_the_global_bootstrap(region):
    with pytest.raises(region_mod.StrictLocalityUnavailableError) as err:
        _resolve(region, LocalityMode.STRICT)
    assert region in str(err.value)
    assert "strict" in str(err.value)


@pytest.mark.parametrize("region", _UNLISTED)
def test_strict_refusal_applies_when_no_candidate_is_configured(region):
    config = ModelConfig(locality_mode=LocalityMode.STRICT)
    with pytest.raises(region_mod.StrictLocalityUnavailableError):
        resolve_model("s", SlotRequirements(), config, {}, region, _BOOTSTRAP)


def test_strict_refusal_applies_to_gov_and_china_partitions():
    for region in ("us-gov-west-1", "us-gov-east-1", "cn-north-1", "cn-northwest-1"):
        with pytest.raises(region_mod.StrictLocalityUnavailableError):
            _resolve(region, LocalityMode.STRICT)


def test_strict_refusal_is_counted_once_with_component(capsys):
    with pytest.raises(region_mod.StrictLocalityUnavailableError):
        _resolve("us-gov-west-1", LocalityMode.STRICT)
    metrics = _refusal_metrics(capsys)
    assert len(metrics) == 1
    assert metrics[0]["Component"] == "resolver"
    declared = metrics[0]["_aws"]["CloudWatchMetrics"][0]
    assert declared["Namespace"] == "Citadel/Arbiter"
    assert declared["Metrics"][0]["Name"] == "StrictLocalityRefusal"


def test_strict_refusal_error_is_a_runtime_error_not_a_region_error():
    assert issubclass(region_mod.StrictLocalityUnavailableError, RuntimeError)
    assert not issubclass(
        region_mod.StrictLocalityUnavailableError, region_mod.RegionUnresolvedError
    )


@pytest.mark.parametrize("mode", [LocalityMode.OFF, LocalityMode.REGIONAL_PREFERRED])
@pytest.mark.parametrize("region", _UNLISTED)
def test_outside_strict_unlisted_region_still_falls_back_to_the_global_bootstrap(region, mode):
    result = _resolve(region, mode, catalog={})
    assert result.model_id == _BOOTSTRAP
    assert result.source == ResolutionSource.BOOTSTRAP


@pytest.mark.parametrize("region", _LISTED)
def test_strict_listed_region_still_falls_back_to_the_bootstrap_without_error(region, capsys):
    result = _resolve(region, LocalityMode.STRICT, catalog={})
    assert result.model_id == _BOOTSTRAP
    assert result.source == ResolutionSource.BOOTSTRAP
    assert _refusal_metrics(capsys) == []


def test_strict_listed_region_still_resolves_its_regional_profile():
    entry = _entry({"eu": "eu.provider.base", "global": "global.provider.base"})
    assert _resolve("eu-west-1", LocalityMode.STRICT, catalog={"m": entry}).model_id == "eu.provider.base"


def test_bootstrap_model_id_builder_is_unchanged_for_unlisted_regions():
    assert region_mod.bootstrap_model_id("us-gov-west-1", "anthropic.base") == "global.anthropic.base"


@settings(max_examples=300, deadline=None)
@given(st.text(max_size=20))
def test_strict_never_returns_a_global_or_cross_region_id_for_an_unlisted_region(region):
    listed = region_mod.known_region_prefix(region) is not None
    try:
        result = _resolve(region, LocalityMode.STRICT, catalog={})
    except region_mod.StrictLocalityUnavailableError:
        assert not listed
        return
    assert listed
    assert result.source == ResolutionSource.BOOTSTRAP
