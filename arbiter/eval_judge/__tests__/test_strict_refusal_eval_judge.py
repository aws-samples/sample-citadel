"""CIT-762: the judge slot refuses (does not degrade to a global id) under strict locality."""
import os
import sys
from unittest.mock import MagicMock, patch

import pytest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

os.environ.setdefault("EVENT_BUS_NAME", "fake-bus")
os.environ.setdefault("MODEL_CONFIG_TABLE", "fake-model-config")
os.environ.setdefault("MODEL_CATALOG_TABLE", "fake-model-catalog")
os.environ.setdefault("REPLAY_BUCKET_PARAM", "/citadel/eval-replay-bucket-test")

import common.region as region_mod  # noqa: E402
import eval_judge.index as ej  # noqa: E402


def _resource(locality):
    config = MagicMock()
    config.get_item.return_value = {"Item": {
        "scope": "platform", "globalDefaultKey": "k", "slotDefaults": {},
        "orgDefaults": {}, "agentOverrides": {}, "localityMode": locality,
    }}
    catalog = MagicMock()
    catalog.scan.return_value = {"Items": [{
        "modelKey": "k", "provider": "anthropic", "baseModelId": "anthropic.claude-sonnet-4-6",
        "status": "enabled", "modality": "text", "invocationMode": "converse",
        "supportsTools": False, "supportsSystemPrompt": True, "supportsStreaming": True,
        "regionProfiles": {"global": "global.anthropic.claude-sonnet-4-6"},
    }]}
    resource = MagicMock()
    resource.Table.side_effect = lambda name: (
        config if name == os.environ["MODEL_CONFIG_TABLE"] else catalog
    )
    return resource


def _resolve(region, locality):
    with patch.dict(os.environ, {"AWS_REGION": region}), \
            patch.object(ej, "_ddb_resource", return_value=_resource(locality)):
        return ej._resolve_judge_model()


@pytest.mark.parametrize("region", ["us-gov-west-1", "cn-north-1", "xx-unknown-9"])
def test_strict_unlisted_region_raises_instead_of_degrading_to_the_global_bootstrap(region):
    with pytest.raises(region_mod.StrictLocalityUnavailableError):
        _resolve(region, "strict")


def test_outside_strict_unlisted_region_uses_the_global_profile():
    assert _resolve("us-gov-west-1", "off").model_id == "global.anthropic.claude-sonnet-4-6"


def test_other_resolution_failures_still_degrade_to_the_bootstrap_default():
    with patch.dict(os.environ, {"AWS_REGION": "us-gov-west-1"}), \
            patch.object(ej, "_ddb_resource", side_effect=RuntimeError("ddb down")):
        resolved = ej._resolve_judge_model()
    assert resolved.model_id == "global.anthropic.claude-sonnet-4-6"
