import os
import sys

import pytest

sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "..")))
from region import known_region_prefix  # noqa: E402


@pytest.mark.parametrize("region,expected", [
    ("us-east-1", "us"),
    ("eu-west-1", "eu"),
    ("ap-southeast-2", "au"),
    ("ap-northeast-1", "apac"),
    ("me-south-1", "me"),
    ("ca-central-1", "ca"),
    ("sa-east-1", "sa"),
    ("af-south-1", "af"),
    ("unknown-region-1", None),
    ("us-gov-west-1", None),
    ("cn-north-1", None),
])
def test_known_region_prefix(region, expected):
    assert known_region_prefix(region) == expected


def test_deployment_region_reads_aws_region(monkeypatch):
    from region import deployment_region
    monkeypatch.setenv("AWS_REGION", "eu-west-1")
    assert deployment_region() == "eu-west-1"


def test_deployment_region_falls_back_to_default_region(monkeypatch):
    from region import deployment_region
    monkeypatch.delenv("AWS_REGION", raising=False)
    monkeypatch.setenv("AWS_DEFAULT_REGION", "ca-central-1")
    assert deployment_region() == "ca-central-1"


def test_deployment_region_raises_when_absent(monkeypatch):
    from region import RegionUnresolvedError, deployment_region
    monkeypatch.delenv("AWS_REGION", raising=False)
    monkeypatch.delenv("AWS_DEFAULT_REGION", raising=False)
    with pytest.raises(RegionUnresolvedError):
        deployment_region()


def test_strict_rejects_unknown_region_prefix():
    from model_resolver import resolve_profile
    from model_types import (CatalogEntry, InvocationMode, LocalityMode, Modality,
                             ModelStatus, ProfileScope)
    entry = CatalogEntry(
        model_key="m", provider="provider", base_model_id="provider.base",
        status=ModelStatus.ENABLED, modality=Modality.TEXT,
        invocation_mode=InvocationMode.CONVERSE, supports_tools=True,
        supports_system_prompt=True, supports_streaming=True,
        region_profiles={"us": "us.provider.base"})
    profile, scope, _ = resolve_profile(entry, "mars-north-1", LocalityMode.STRICT)
    assert profile is None and scope == ProfileScope.NONE
