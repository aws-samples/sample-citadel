"""Under strict locality an unknown region prefix is rejected, never mapped to 'us'.

Outside strict locality see test_unlisted_region.py (CIT-708)."""
import pytest

from common.model_resolver import resolve_profile
from common.model_types import (
    CatalogEntry,
    InvocationMode,
    LocalityMode,
    Modality,
    ModelStatus,
    ProfileScope,
)
from common.region import known_region_prefix


def _entry(profiles):
    return CatalogEntry(
        model_key="m", provider="provider", base_model_id="provider.base",
        status=ModelStatus.ENABLED, modality=Modality.TEXT,
        invocation_mode=InvocationMode.CONVERSE, supports_tools=True,
        supports_system_prompt=True, supports_streaming=True,
        region_profiles=profiles,
    )


def test_strict_rejects_unknown_region_even_when_us_profile_exists():
    entry = _entry({"us": "us.provider.base"})
    profile, scope, warnings = resolve_profile(entry, "mars-north-1", LocalityMode.STRICT)
    assert profile is None
    assert scope == ProfileScope.NONE
    assert warnings and "mars-north-1" in warnings[0]


def test_strict_still_resolves_known_region():
    eu = known_region_prefix("eu-west-1")
    entry = _entry({eu: f"{eu}.provider.base"})
    profile, scope, _ = resolve_profile(entry, "eu-west-1", LocalityMode.STRICT)
    assert (profile, scope) == (f"{eu}.provider.base", ProfileScope.REGIONAL)
