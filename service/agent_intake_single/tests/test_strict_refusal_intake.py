"""CIT-762: the intake and extraction slots refuse (do not swallow) a strict-locality refusal."""
import os, sys
from unittest.mock import MagicMock

import pytest

sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), '..')))
import region as region_mod  # noqa: E402
from model_config_loader import load_extraction_model_id, load_intake_model_id  # noqa: E402
from model_resolver import resolve_model  # noqa: E402
from model_types import LocalityMode, ModelConfig, SlotRequirements  # noqa: E402

_CONFIG_TABLE = 'model-config-table'
_CATALOG_TABLE = 'model-catalog-table'
_FALLBACK = 'global.p.model-x'


def _resource(locality):
    config = MagicMock()
    config.get_item.return_value = {'Item': {
        'scope': 'platform', 'globalDefaultKey': 'k', 'slotDefaults': {},
        'orgDefaults': {}, 'agentOverrides': {}, 'localityMode': locality,
    }}
    catalog = MagicMock()
    catalog.scan.return_value = {'Items': [{
        'modelKey': 'k', 'provider': 'p', 'baseModelId': 'p.model-1',
        'status': 'enabled', 'modality': 'text', 'invocationMode': 'converse',
        'supportsTools': True, 'supportsSystemPrompt': True, 'supportsStreaming': True,
        'regionProfiles': {'global': 'global.p.model-1'},
    }]}
    resource = MagicMock()
    resource.Table.side_effect = lambda name: {_CONFIG_TABLE: config, _CATALOG_TABLE: catalog}[name]
    return resource


@pytest.fixture(autouse=True)
def _tables(monkeypatch):
    monkeypatch.setenv('MODEL_CONFIG_TABLE', _CONFIG_TABLE)
    monkeypatch.setenv('MODEL_CATALOG_TABLE', _CATALOG_TABLE)


@pytest.mark.parametrize('loader', [load_intake_model_id, load_extraction_model_id])
@pytest.mark.parametrize('region', ['us-gov-west-1', 'cn-north-1', 'xx-unknown-9'])
def test_strict_unlisted_region_raises_instead_of_returning_the_fallback(loader, region):
    with pytest.raises(region_mod.StrictLocalityUnavailableError):
        loader(region=region, fallback_model_id=_FALLBACK, dynamodb_resource=_resource('strict'))


@pytest.mark.parametrize('loader', [load_intake_model_id, load_extraction_model_id])
def test_outside_strict_unlisted_region_uses_the_catalog_global_profile(loader):
    assert loader(
        region='us-gov-west-1', fallback_model_id=_FALLBACK, dynamodb_resource=_resource('off'),
    ) == 'global.p.model-1'


@pytest.mark.parametrize('loader', [load_intake_model_id, load_extraction_model_id])
def test_strict_listed_region_is_unchanged(loader):
    assert loader(
        region='eu-west-1', fallback_model_id='eu.p.fallback', dynamodb_resource=_resource('strict'),
    ) == 'eu.p.fallback'


def test_resolver_refuses_strict_unlisted_region_and_counts_it(capsys):
    config = ModelConfig(locality_mode=LocalityMode.STRICT)
    with pytest.raises(region_mod.StrictLocalityUnavailableError):
        resolve_model('s', SlotRequirements(), config, {}, 'us-gov-west-1', _FALLBACK)
    assert region_mod.STRICT_REFUSAL_METRIC in capsys.readouterr().out
