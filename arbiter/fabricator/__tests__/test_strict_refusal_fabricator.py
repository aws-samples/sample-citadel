"""CIT-762: the fabricator model loader refuses (does not swallow) a strict-locality refusal."""
from unittest.mock import MagicMock

import pytest

import common.region as region_mod
from model_config_loader import load_model_id

_FALLBACK = 'global.p.model-x'
_CFG_TABLE = 'citadel-model-config-test'
_CAT_TABLE = 'citadel-model-catalog-test'


def _resource(locality):
    cfg = MagicMock()
    cfg.get_item.return_value = {'Item': {
        'scope': 'platform', 'globalDefaultKey': 'm5', 'slotDefaults': {},
        'orgDefaults': {}, 'agentOverrides': {}, 'localityMode': locality,
    }}
    cat = MagicMock()
    cat.scan.return_value = {'Items': [{
        'modelKey': 'm5', 'provider': 'p', 'baseModelId': 'p.model-5',
        'status': 'enabled', 'modality': 'text', 'invocationMode': 'converse',
        'supportsTools': True, 'supportsSystemPrompt': True, 'supportsStreaming': True,
        'regionProfiles': {'global': 'global.p.model-5'},
    }]}
    resource = MagicMock()
    resource.Table.side_effect = lambda name: {_CFG_TABLE: cfg, _CAT_TABLE: cat}[name]
    return resource


@pytest.fixture(autouse=True)
def _tables(monkeypatch):
    monkeypatch.setenv('MODEL_CONFIG_TABLE', _CFG_TABLE)
    monkeypatch.setenv('MODEL_CATALOG_TABLE', _CAT_TABLE)


@pytest.mark.parametrize('region', ['us-gov-west-1', 'cn-north-1', 'xx-unknown-9'])
def test_strict_unlisted_region_raises_instead_of_returning_the_fallback(region):
    with pytest.raises(region_mod.StrictLocalityUnavailableError):
        load_model_id(region=region, fallback_model_id=_FALLBACK, dynamodb_resource=_resource('strict'))


@pytest.mark.parametrize('locality', ['off', 'regional_preferred'])
def test_outside_strict_unlisted_region_uses_the_catalog_global_profile(locality):
    result = load_model_id(
        region='us-gov-west-1', fallback_model_id=_FALLBACK, dynamodb_resource=_resource(locality),
    )
    assert result == 'global.p.model-5'


def test_strict_listed_region_is_unchanged():
    result = load_model_id(
        region='eu-west-1', fallback_model_id='eu.p.fallback', dynamodb_resource=_resource('strict'),
    )
    assert result == 'eu.p.fallback'


def test_other_failures_still_return_the_fallback():
    resource = MagicMock()
    resource.Table.side_effect = RuntimeError('ddb down')
    assert load_model_id(
        region='us-gov-west-1', fallback_model_id=_FALLBACK, dynamodb_resource=resource,
    ) == _FALLBACK
