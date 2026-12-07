"""CIT-676: the fabricator model loader must read every page of the catalogue.

Before the fix the loader made one ``table.scan()`` call, so once the model
catalogue outgrew one page (at most 1 MB) later rows dropped out without an
error. The scan now goes through the bounded shared paginator
(``common.dynamo_pagination.paginate_pages``). The loader's contract is kept:
any failure, a failed later page and a hit page cap included, returns the
caller's fallback, and a partial catalogue is never used as if it were
complete. All ids are generic placeholders.
"""
from unittest.mock import MagicMock

import model_config_loader
from model_config_loader import load_model_id

_FALLBACK = 'fallback.p.model-x'
_CFG_TABLE = 'citadel-model-config-test'
_CAT_TABLE = 'citadel-model-catalog-test'
_RESOLVED = 'us.p.model-mx'

_CONFIG = {'Item': {
    'scope': 'platform',
    'globalDefaultKey': 'mx',
    'slotDefaults': {},
    'orgDefaults': {},
    'agentOverrides': {},
    'localityMode': 'off',
}}


def _row(key, status='enabled'):
    return {
        'modelKey': key,
        'provider': 'p',
        'baseModelId': f'p.model-{key}',
        'status': status,
        'modality': 'text',
        'invocationMode': 'converse',
        'supportsTools': True,
        'supportsSystemPrompt': True,
        'supportsStreaming': True,
        'regionProfiles': {'us': f'us.p.model-{key}', 'global': f'global.p.model-{key}'},
    }


def _filler(key):
    """A catalogue row that cannot satisfy the fabricator slot."""
    return _row(key, status='disabled')


def _page(rows, last_key=None):
    page = {'Items': rows}
    if last_key is not None:
        page['LastEvaluatedKey'] = last_key
    return page


def _resource(scan_side_effect=None, scan_return=None):
    cfg_table = MagicMock(name='cfg_table')
    cfg_table.get_item.return_value = _CONFIG
    cat_table = MagicMock(name='cat_table')
    if scan_side_effect is not None:
        cat_table.scan.side_effect = scan_side_effect
    else:
        cat_table.scan.return_value = scan_return

    def _route(name):
        if name == _CFG_TABLE:
            return cfg_table
        if name == _CAT_TABLE:
            return cat_table
        raise AssertionError(f'unexpected table name: {name}')

    resource = MagicMock(name='dynamodb_resource')
    resource.Table.side_effect = _route
    return resource, cat_table


def _load(monkeypatch, resource):
    monkeypatch.setenv('MODEL_CONFIG_TABLE', _CFG_TABLE)
    monkeypatch.setenv('MODEL_CATALOG_TABLE', _CAT_TABLE)
    return load_model_id(
        region='us-east-1',
        fallback_model_id=_FALLBACK,
        dynamodb_resource=resource,
    )


def test_three_page_catalogue_resolves_a_model_found_only_on_the_last_page(monkeypatch):
    resource, table = _resource(scan_side_effect=[
        _page([_filler('a')], {'modelKey': 'a'}),
        _page([_filler('b')], {'modelKey': 'b'}),
        _page([_row('mx')]),
    ])

    assert _load(monkeypatch, resource) == _RESOLVED
    assert table.scan.call_count == 3


def test_three_page_catalogue_resolves_a_model_found_only_on_the_first_page(monkeypatch):
    resource, table = _resource(scan_side_effect=[
        _page([_row('mx')], {'modelKey': 'mx'}),
        _page([_filler('b')], {'modelKey': 'b'}),
        _page([_filler('c')]),
    ])

    assert _load(monkeypatch, resource) == _RESOLVED
    assert table.scan.call_count == 3


def test_three_page_catalogue_resolves_a_model_found_only_on_the_middle_page(monkeypatch):
    resource, table = _resource(scan_side_effect=[
        _page([_filler('a')], {'modelKey': 'a'}),
        _page([_row('mx')], {'modelKey': 'mx'}),
        _page([_filler('c')]),
    ])

    assert _load(monkeypatch, resource) == _RESOLVED
    assert table.scan.call_count == 3


def test_three_page_catalogue_passes_the_rows_of_every_page_to_the_resolver(monkeypatch):
    seen = {}
    real = model_config_loader.resolve_model_id_from_items

    def spy(**kwargs):
        seen['keys'] = [row['modelKey'] for row in kwargs['catalog_items']]
        return real(**kwargs)

    monkeypatch.setattr(model_config_loader, 'resolve_model_id_from_items', spy)
    resource, _ = _resource(scan_side_effect=[
        _page([_filler('a')], {'modelKey': 'a'}),
        _page([_filler('b')], {'modelKey': 'b'}),
        _page([_row('mx')]),
    ])

    assert _load(monkeypatch, resource) == _RESOLVED
    assert seen['keys'] == ['a', 'b', 'mx']


def test_each_page_resumes_from_the_previous_last_evaluated_key(monkeypatch):
    resource, table = _resource(scan_side_effect=[
        _page([_filler('a')], {'modelKey': 'a'}),
        _page([_filler('b')], {'modelKey': 'b'}),
        _page([_row('mx')]),
    ])

    _load(monkeypatch, resource)

    calls = table.scan.call_args_list
    assert 'ExclusiveStartKey' not in calls[0].kwargs
    assert calls[1].kwargs['ExclusiveStartKey'] == {'modelKey': 'a'}
    assert calls[2].kwargs['ExclusiveStartKey'] == {'modelKey': 'b'}


def test_scan_arguments_other_than_the_start_key_are_identical_on_every_page(monkeypatch):
    resource, table = _resource(scan_side_effect=[
        _page([_filler('a')], {'modelKey': 'a'}),
        _page([_filler('b')], {'modelKey': 'b'}),
        _page([_row('mx')]),
    ])

    _load(monkeypatch, resource)

    rest = [
        {k: v for k, v in c.kwargs.items() if k != 'ExclusiveStartKey'}
        for c in table.scan.call_args_list
    ]
    assert len(rest) == 3
    assert rest[0] == rest[1] == rest[2]


def test_failure_on_page_two_returns_the_fallback_like_a_failure_on_page_one(monkeypatch):
    first_page_fails, _ = _resource(scan_side_effect=[RuntimeError('boom-first')])
    later_page_fails, table = _resource(scan_side_effect=[
        # The usable model is on page 1: a partial read would resolve it.
        _page([_row('mx')], {'modelKey': 'mx'}),
        RuntimeError('boom-later'),
    ])

    on_page_one = _load(monkeypatch, first_page_fails)
    on_page_two = _load(monkeypatch, later_page_fails)

    assert on_page_one == _FALLBACK
    assert on_page_two == on_page_one
    assert table.scan.call_count == 2


def test_hitting_the_page_cap_returns_the_fallback_not_a_partial_catalogue(monkeypatch):
    monkeypatch.setattr(model_config_loader, '_CATALOG_MAX_PAGES', 3)
    # The usable model is on page 1 and the key never ends.
    resource, table = _resource(scan_return=_page([_row('mx')], {'modelKey': 'again'}))

    assert _load(monkeypatch, resource) == _FALLBACK
    assert table.scan.call_count == 3


def test_page_cap_default_is_bounded_and_not_the_helper_default():
    assert 0 < model_config_loader._CATALOG_MAX_PAGES <= 1000


def test_empty_catalogue_returns_the_fallback(monkeypatch):
    resource, table = _resource(scan_side_effect=[_page([])])

    assert _load(monkeypatch, resource) == _FALLBACK
    assert table.scan.call_count == 1


def test_one_page_catalogue_resolves_with_a_single_scan(monkeypatch):
    resource, table = _resource(scan_side_effect=[_page([_row('mx'), _filler('a')])])

    assert _load(monkeypatch, resource) == _RESOLVED
    assert table.scan.call_count == 1
    assert table.scan.call_args.kwargs == {}
