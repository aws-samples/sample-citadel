import pytest

from common.region import known_region_prefix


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
