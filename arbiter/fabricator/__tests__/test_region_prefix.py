import os
import sys

import pytest

from common.region import (
    bootstrap_model_id as arbiter_bootstrap,
    known_region_prefix as arbiter_prefix,
)

# The intake service is a separate build/deploy unit with its own copy of the
# pure prefix helper. Load it directly (no heavy dependencies) and assert the
# two copies agree so they cannot drift apart.
_SERVICE_DIR = os.path.abspath(
    os.path.join(os.path.dirname(__file__), "..", "..", "..", "service", "agent_intake_single")
)
if _SERVICE_DIR not in sys.path:
    sys.path.append(_SERVICE_DIR)
from region import (  # noqa: E402
    bootstrap_model_id as service_bootstrap,
    known_region_prefix as service_prefix,
)


@pytest.mark.parametrize("region", [
    "us-east-1", "us-west-2", "eu-west-1", "eu-central-1",
    "ap-southeast-2", "ap-northeast-1", "ap-south-1",
    "me-south-1", "ca-central-1", "sa-east-1", "af-south-1",
    "unknown-region-1", "", "us-gov-west-1", "us-gov-east-1", "cn-north-1",
    "cn-northwest-1", "us-iso-east-1",
])
def test_arbiter_and_service_prefix_agree(region):
    assert arbiter_prefix(region) == service_prefix(region)


@pytest.mark.parametrize("region", [
    "us-east-1", "eu-west-1", "ap-southeast-2", "us-gov-west-1", "cn-north-1",
    "unknown-region-1", "",
])
def test_arbiter_and_service_bootstrap_ids_agree(region):
    assert arbiter_bootstrap(region, "anthropic.base") == service_bootstrap(region, "anthropic.base")
