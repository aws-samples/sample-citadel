"""CIT-708: an unlisted region never maps to the 'us' inference profile.

Vote (2026-12-10, architect, security-architect, coder): option B. Outside
strict data locality an unlisted region uses the catalog entry's global
profile with a counted warning; an entry without a global profile is rejected
so resolution falls through. No ``us.`` id is ever constructed for a region
that is not a listed US commercial region. Strict locality is unchanged.
"""
import json
import os

import pytest
from hypothesis import given, settings
from hypothesis import strategies as st

from common.model_resolver import resolve_model, resolve_profile
from common.model_types import (
    CatalogEntry,
    InvocationMode,
    LocalityMode,
    ModelConfig,
    ModelStatus,
    Modality,
    ProfileScope,
    ResolutionSource,
    SlotRequirements,
)
from common.region import UNLISTED_REGION_METRIC, bootstrap_model_id, known_region_prefix

with open(
    os.path.join(os.path.dirname(__file__), "region-prefix-cases.json"),
    encoding="utf-8",
) as _cases_file:
    _CASES = json.load(_cases_file)["cases"]
_US_COMMERCIAL = {"us-east-1", "us-east-2", "us-west-1", "us-west-2"}
_NON_STRICT = [LocalityMode.OFF, LocalityMode.REGIONAL_PREFERRED]
_UNLISTED = [c["region"] for c in _CASES if c["prefix"] is None]


def _entry(profiles):
    return CatalogEntry(
        model_key="m", provider="provider", base_model_id="provider.base",
        status=ModelStatus.ENABLED, modality=Modality.TEXT,
        invocation_mode=InvocationMode.CONVERSE, supports_tools=True,
        supports_system_prompt=True, supports_streaming=True,
        region_profiles=profiles,
    )


def _emf_lines(capsys):
    out = capsys.readouterr().out
    return [json.loads(line) for line in out.splitlines() if line.startswith("{")]


@pytest.mark.parametrize("case", _CASES, ids=lambda c: repr(c["region"]))
def test_known_region_prefix_matches_shared_table(case):
    assert known_region_prefix(case["region"]) == case["prefix"]


@pytest.mark.parametrize("region", ["us-gov-west-1", "us-gov-east-1", "cn-north-1", "cn-northwest-1"])
def test_gov_and_china_partitions_are_not_us(region):
    assert known_region_prefix(region) is None


@pytest.mark.parametrize("mode", _NON_STRICT)
@pytest.mark.parametrize("region", _UNLISTED)
def test_unlisted_region_uses_global_profile_not_us(mode, region):
    entry = _entry({"us": "us.provider.base", "global": "global.provider.base"})
    profile, scope, warnings = resolve_profile(entry, region, mode)
    assert (profile, scope) == ("global.provider.base", ProfileScope.GLOBAL)
    assert warnings and region in warnings[0]


@pytest.mark.parametrize("mode", _NON_STRICT)
@pytest.mark.parametrize("region", _UNLISTED)
def test_unlisted_region_without_global_profile_is_rejected_not_constructed(mode, region):
    for profiles in ({}, {"us": "us.provider.base"}):
        profile, scope, warnings = resolve_profile(_entry(profiles), region, mode)
        assert profile is None
        assert scope == ProfileScope.NONE
        assert warnings


@pytest.mark.parametrize("mode", _NON_STRICT)
def test_resolver_falls_through_to_bootstrap_when_no_global_profile(mode):
    config = ModelConfig(global_default_key="m", locality_mode=mode)
    result = resolve_model(
        "s", SlotRequirements(), config, {"m": _entry({"us": "us.provider.base"})},
        "us-gov-west-1", "bootstrap-id",
    )
    assert result.source == ResolutionSource.BOOTSTRAP
    assert result.model_id == "bootstrap-id"


@pytest.mark.parametrize("mode", _NON_STRICT)
def test_resolver_uses_global_profile_for_unlisted_region(mode):
    config = ModelConfig(global_default_key="m", locality_mode=mode)
    entry = _entry({"us": "us.provider.base", "global": "global.provider.base"})
    result = resolve_model("s", SlotRequirements(), config, {"m": entry}, "cn-north-1", "bootstrap-id")
    assert result.model_id == "global.provider.base"
    assert result.profile_scope == ProfileScope.GLOBAL
    assert result.warnings


def test_listed_us_region_still_uses_us_profile():
    entry = _entry({"us": "us.provider.base", "global": "global.provider.base"})
    assert resolve_profile(entry, "us-west-2", LocalityMode.OFF) == (
        "us.provider.base", ProfileScope.REGIONAL, (),
    )


@pytest.mark.parametrize("region", _UNLISTED)
def test_strict_still_rejects_unlisted_region(region):
    entry = _entry({"us": "us.provider.base", "global": "global.provider.base"})
    profile, scope, warnings = resolve_profile(entry, region, LocalityMode.STRICT)
    assert profile is None and scope == ProfileScope.NONE and warnings


@pytest.mark.parametrize("region", ["us-gov-west-1", "xx-unknown-9"])
def test_unlisted_region_warning_is_counted(region, capsys):
    resolve_profile(_entry({"global": "global.provider.base"}), region, LocalityMode.OFF)
    metrics = [
        m for m in _emf_lines(capsys)
        if UNLISTED_REGION_METRIC in m.get("_aws", {}).get("CloudWatchMetrics", [{}])[0].get("Metrics", [{}])[0].get("Name", "")
    ]
    assert len(metrics) == 1
    assert metrics[0][UNLISTED_REGION_METRIC] == 1
    assert metrics[0]["Component"] == "resolver"


def test_listed_region_emits_no_metric(capsys):
    resolve_profile(_entry({"us": "us.provider.base"}), "us-east-1", LocalityMode.OFF)
    assert _emf_lines(capsys) == []


# ---- bootstrap (fallback) ids -------------------------------------------

def test_bootstrap_model_id_uses_listed_prefix():
    assert bootstrap_model_id("eu-west-1", "anthropic.base") == "eu.anthropic.base"
    assert bootstrap_model_id("us-east-1", "anthropic.base") == "us.anthropic.base"


@pytest.mark.parametrize("region", _UNLISTED)
def test_bootstrap_model_id_for_unlisted_region_is_global_and_counted(region, capsys):
    assert bootstrap_model_id(region, "anthropic.base") == "global.anthropic.base"
    lines = _emf_lines(capsys)
    assert len(lines) == 1 and lines[0]["Component"] == "bootstrap_fallback"


@settings(max_examples=300, deadline=None)
@given(st.text(max_size=20))
def test_no_input_region_reaches_us_unless_listed_us_commercial(region):
    entry = _entry({"us": "us.provider.base", "global": "global.provider.base"})
    ids = [bootstrap_model_id(region, "anthropic.base")]
    for mode in _NON_STRICT + [LocalityMode.STRICT]:
        ids.append(resolve_profile(entry, region, mode)[0])
    reaches_us = any(i is not None and i.startswith("us.") for i in ids)
    assert reaches_us == (region in _US_COMMERCIAL)


@settings(max_examples=200, deadline=None)
@given(st.sampled_from(["us-", "us-gov-", "cn-", "xx-", "eu-", ""]), st.text(max_size=12))
def test_prefix_shaped_inputs_never_reach_us_unless_listed(stem, tail):
    region = stem + tail
    assert (known_region_prefix(region) == "us") == (region in _US_COMMERCIAL)
