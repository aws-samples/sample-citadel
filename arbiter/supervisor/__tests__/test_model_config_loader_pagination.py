"""CIT-718: the supervisor model loader must read every page of the catalogue.

Before the fix both read sites (``load_model_id`` and ``resolve_agent_override``)
made one ``table.scan()`` call, so once the model catalogue outgrew one page (at
most 1 MB) later rows dropped out without an error. Both scans now go through the
bounded shared paginator (``common.dynamo_pagination.paginate_pages``). The
loader's contract is kept: any failure, a failed later page and a hit page cap
included, returns the caller's fallback (``load_model_id``) or ``None``
(``resolve_agent_override``), and a partial catalogue is never used as if it were
complete. All ids are generic placeholders.
"""
from unittest.mock import MagicMock

from model_config_loader import (
    _CATALOG_MAX_PAGES,
    load_model_id,
    resolve_agent_override,
    resolve_model_id_from_items,
    resolve_model_key_to_id,
)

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
    """A catalogue row that cannot satisfy the supervisor slot."""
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


def _env(monkeypatch):
    monkeypatch.setenv('MODEL_CONFIG_TABLE', _CFG_TABLE)
    monkeypatch.setenv('MODEL_CATALOG_TABLE', _CAT_TABLE)


def _load(monkeypatch, resource):
    _env(monkeypatch)
    return load_model_id(
        region='us-east-1',
        fallback_model_id=_FALLBACK,
        dynamodb_resource=resource,
    )


def _override(monkeypatch, resource, key='mx'):
    _env(monkeypatch)
    return resolve_agent_override(key, 'us-east-1', dynamodb_resource=resource)


def _three_pages(target_page):
    """Three pages; the usable row 'mx' sits only on ``target_page`` (0-based)."""
    pages = []
    for i, name in enumerate(['a', 'b', 'c']):
        row = _row('mx') if i == target_page else _filler(name)
        pages.append(_page([row], {'modelKey': name} if i < 2 else None))
    return pages


# ---------------------------------------------------------------------------
# load_model_id
# ---------------------------------------------------------------------------

def test_load_model_id_resolves_a_model_found_only_on_the_last_page(monkeypatch):
    resource, table = _resource(scan_side_effect=_three_pages(2))

    assert _load(monkeypatch, resource) == _RESOLVED
    assert table.scan.call_count == 3


def test_load_model_id_resolves_a_model_found_only_on_the_first_page(monkeypatch):
    resource, table = _resource(scan_side_effect=_three_pages(0))

    assert _load(monkeypatch, resource) == _RESOLVED
    assert table.scan.call_count == 3


def test_load_model_id_resolves_a_model_found_only_on_the_middle_page(monkeypatch):
    resource, table = _resource(scan_side_effect=_three_pages(1))

    assert _load(monkeypatch, resource) == _RESOLVED
    assert table.scan.call_count == 3


def test_load_model_id_passes_the_rows_of_every_page_to_the_resolver(monkeypatch):
    seen = {}
    real = resolve_model_id_from_items

    def spy(**kwargs):
        seen['keys'] = [row['modelKey'] for row in kwargs['catalog_items']]
        return real(**kwargs)

    monkeypatch.setattr('model_config_loader.resolve_model_id_from_items', spy)
    resource, _ = _resource(scan_side_effect=_three_pages(2))

    assert _load(monkeypatch, resource) == _RESOLVED
    assert seen['keys'] == ['a', 'b', 'mx']


def test_load_model_id_each_page_resumes_from_the_previous_last_evaluated_key(monkeypatch):
    resource, table = _resource(scan_side_effect=_three_pages(2))

    _load(monkeypatch, resource)

    calls = table.scan.call_args_list
    assert 'ExclusiveStartKey' not in calls[0].kwargs
    assert calls[1].kwargs['ExclusiveStartKey'] == {'modelKey': 'a'}
    assert calls[2].kwargs['ExclusiveStartKey'] == {'modelKey': 'b'}


def test_load_model_id_scan_arguments_other_than_the_start_key_are_identical_on_every_page(
    monkeypatch,
):
    resource, table = _resource(scan_side_effect=_three_pages(2))

    _load(monkeypatch, resource)

    rest = [
        {k: v for k, v in c.kwargs.items() if k != 'ExclusiveStartKey'}
        for c in table.scan.call_args_list
    ]
    assert len(rest) == 3
    assert rest[0] == rest[1] == rest[2]


def test_load_model_id_failure_on_page_two_returns_the_fallback_like_page_one(monkeypatch):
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


def test_load_model_id_hitting_the_page_cap_returns_the_fallback_not_a_partial_catalogue(
    monkeypatch,
):
    monkeypatch.setattr('model_config_loader._CATALOG_MAX_PAGES', 3)
    # The usable model is on page 1 and the key never ends.
    resource, table = _resource(scan_return=_page([_row('mx')], {'modelKey': 'again'}))

    assert _load(monkeypatch, resource) == _FALLBACK
    assert table.scan.call_count == 3


def test_load_model_id_empty_catalogue_returns_the_fallback(monkeypatch):
    resource, table = _resource(scan_side_effect=[_page([])])

    assert _load(monkeypatch, resource) == _FALLBACK
    assert table.scan.call_count == 1


def test_load_model_id_one_page_catalogue_resolves_with_a_single_scan(monkeypatch):
    resource, table = _resource(scan_side_effect=[_page([_row('mx'), _filler('a')])])

    assert _load(monkeypatch, resource) == _RESOLVED
    assert table.scan.call_count == 1
    assert table.scan.call_args.kwargs == {}


# ---------------------------------------------------------------------------
# resolve_agent_override
# ---------------------------------------------------------------------------

def test_override_resolves_a_key_found_only_on_the_last_page(monkeypatch):
    resource, table = _resource(scan_side_effect=_three_pages(2))

    assert _override(monkeypatch, resource) == _RESOLVED
    assert table.scan.call_count == 3


def test_override_resolves_a_key_found_only_on_the_first_page(monkeypatch):
    resource, table = _resource(scan_side_effect=_three_pages(0))

    assert _override(monkeypatch, resource) == _RESOLVED
    assert table.scan.call_count == 3


def test_override_resolves_a_key_found_only_on_the_middle_page(monkeypatch):
    resource, table = _resource(scan_side_effect=_three_pages(1))

    assert _override(monkeypatch, resource) == _RESOLVED
    assert table.scan.call_count == 3


def test_override_passes_the_rows_of_every_page_to_the_resolver(monkeypatch):
    seen = {}
    real = resolve_model_key_to_id

    def spy(model_key, catalog_items, region, locality):
        seen['keys'] = [row['modelKey'] for row in catalog_items]
        return real(model_key, catalog_items, region, locality)

    monkeypatch.setattr('model_config_loader.resolve_model_key_to_id', spy)
    resource, _ = _resource(scan_side_effect=_three_pages(2))

    assert _override(monkeypatch, resource) == _RESOLVED
    assert seen['keys'] == ['a', 'b', 'mx']


def test_override_each_page_resumes_from_the_previous_last_evaluated_key(monkeypatch):
    resource, table = _resource(scan_side_effect=_three_pages(2))

    _override(monkeypatch, resource)

    calls = table.scan.call_args_list
    assert 'ExclusiveStartKey' not in calls[0].kwargs
    assert calls[1].kwargs['ExclusiveStartKey'] == {'modelKey': 'a'}
    assert calls[2].kwargs['ExclusiveStartKey'] == {'modelKey': 'b'}


def test_override_scan_arguments_other_than_the_start_key_are_identical_on_every_page(
    monkeypatch,
):
    resource, table = _resource(scan_side_effect=_three_pages(2))

    _override(monkeypatch, resource)

    rest = [
        {k: v for k, v in c.kwargs.items() if k != 'ExclusiveStartKey'}
        for c in table.scan.call_args_list
    ]
    assert len(rest) == 3
    assert rest[0] == rest[1] == rest[2]


def test_override_failure_on_page_two_returns_none_like_page_one(monkeypatch):
    first_page_fails, _ = _resource(scan_side_effect=[RuntimeError('boom-first')])
    later_page_fails, table = _resource(scan_side_effect=[
        # The key is on page 1: a partial read would resolve it.
        _page([_row('mx')], {'modelKey': 'mx'}),
        RuntimeError('boom-later'),
    ])

    on_page_one = _override(monkeypatch, first_page_fails)
    on_page_two = _override(monkeypatch, later_page_fails)

    assert on_page_one is None
    assert on_page_two is on_page_one
    assert table.scan.call_count == 2


def test_override_hitting_the_page_cap_returns_none_not_a_partial_catalogue(monkeypatch):
    monkeypatch.setattr('model_config_loader._CATALOG_MAX_PAGES', 3)
    # The key is on page 1 and the scan key never ends.
    resource, table = _resource(scan_return=_page([_row('mx')], {'modelKey': 'again'}))

    assert _override(monkeypatch, resource) is None
    assert table.scan.call_count == 3


def test_override_empty_catalogue_returns_none(monkeypatch):
    resource, table = _resource(scan_side_effect=[_page([])])

    assert _override(monkeypatch, resource) is None
    assert table.scan.call_count == 1


def test_override_one_page_catalogue_resolves_with_a_single_scan(monkeypatch):
    resource, table = _resource(scan_side_effect=[_page([_row('mx'), _filler('a')])])

    assert _override(monkeypatch, resource) == _RESOLVED
    assert table.scan.call_count == 1
    assert table.scan.call_args.kwargs == {}


def test_page_cap_default_is_bounded_and_not_the_helper_default():
    assert 0 < _CATALOG_MAX_PAGES <= 1000
