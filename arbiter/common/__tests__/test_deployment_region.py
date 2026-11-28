"""deployment_region(): the single source of the Bedrock/boto3 region.

One pinned region per deployment. Lambda and AgentCore always set AWS_REGION;
when neither AWS_REGION nor AWS_DEFAULT_REGION is present the helper raises
rather than guessing a literal default.
"""
import pytest

from common.region import (
    RegionUnresolvedError,
    deployment_region,
    known_region_prefix,
)


def test_returns_aws_region_when_set(monkeypatch):
    monkeypatch.setenv("AWS_REGION", "eu-west-1")
    monkeypatch.setenv("AWS_DEFAULT_REGION", "us-east-1")
    assert deployment_region() == "eu-west-1"


def test_falls_back_to_aws_default_region(monkeypatch):
    monkeypatch.delenv("AWS_REGION", raising=False)
    monkeypatch.setenv("AWS_DEFAULT_REGION", "ca-central-1")
    assert deployment_region() == "ca-central-1"


def test_raises_when_both_absent(monkeypatch):
    monkeypatch.delenv("AWS_REGION", raising=False)
    monkeypatch.delenv("AWS_DEFAULT_REGION", raising=False)
    with pytest.raises(RegionUnresolvedError) as exc:
        deployment_region()
    assert "AWS_REGION" in str(exc.value)


def test_empty_values_are_treated_as_absent(monkeypatch):
    monkeypatch.setenv("AWS_REGION", "")
    monkeypatch.setenv("AWS_DEFAULT_REGION", "")
    with pytest.raises(RegionUnresolvedError):
        deployment_region()


def test_empty_aws_region_falls_through_to_default(monkeypatch):
    monkeypatch.setenv("AWS_REGION", "")
    monkeypatch.setenv("AWS_DEFAULT_REGION", "sa-east-1")
    assert deployment_region() == "sa-east-1"


def test_region_unresolved_error_is_a_runtime_error():
    assert issubclass(RegionUnresolvedError, RuntimeError)


@pytest.mark.parametrize("region,expected", [
    ("eu-west-1", "eu"),
    ("us-east-1", "us"),
    ("unknown-region-1", None),
    ("", None),
])
def test_known_region_prefix(region, expected):
    assert known_region_prefix(region) == expected
