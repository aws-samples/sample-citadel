"""CIT-677: the intake model loader must read every page of the catalogue.

Before the fix the loader made one ``table.scan()`` call, so once the model
catalogue outgrew one page (at most 1 MB) later rows dropped out without an
error. The loader now follows ``LastEvaluatedKey`` to the end. Its contract is
kept: any failure, a failed later page and a hit page cap included, returns the
caller's fallback, and a partial catalogue is never used as if it were
complete. Both slots (intake and extraction) share the read. All ids are
generic placeholders.
"""
from unittest.mock import MagicMock

import pytest

import model_config_loader

_CFG_TABLE = 'model-config-table'
_CAT_TABLE = 'model-catalog-table'
_RESOLVED = 'us.p.model-mx'

_CONFIG = {'Item': {'scope': 'platform', 'globalDefaultKey': 'mx'}}

# slot name -> (loader, fallback id)
_SLOTS = {
    'intake': (model_config_loader.load_intake_model_id, 'fallback-intake-id'),
    'extraction': (model_config_loader.load_extraction_model_id, 'fallback-extraction-id'),
}


def _row(key, status='enabled'):
    return {
        'modelKey': key,
        'status': status,
        'modality': 'text',
        'invocationMode': 'converse',
        'supportsTools': True,
        'regionProfiles': {'us': f'us.p.model-{key}'},
    }


def _filler(key):
    """A catalogue row that cannot satisfy either slot."""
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


@pytest.fixture(autouse=True)
def _tables(monkeypatch):
    monkeypatch.setenv('MODEL_CONFIG_TABLE', _CFG_TABLE)
    monkeypatch.setenv('MODEL_CATALOG_TABLE', _CAT_TABLE)


def _load(slot, resource):
    loader, fallback = _SLOTS[slot]
    return loader(
        region='us-east-1',
        fallback_model_id=fallback,
        dynamodb_resource=resource,
    )


slots = pytest.mark.parametrize('slot', sorted(_SLOTS))


@slots
def test_model_found_only_on_the_last_page_is_resolved(slot):
    resource, table = _resource(scan_side_effect=[
        _page([_filler('a')], {'modelKey': 'a'}),
        _page([_filler('b')], {'modelKey': 'b'}),
        _page([_row('mx')]),
    ])

    assert _load(slot, resource) == _RESOLVED
    assert table.scan.call_count == 3


@slots
def test_model_found_only_on_the_first_page_is_resolved(slot):
    resource, table = _resource(scan_side_effect=[
        _page([_row('mx')], {'modelKey': 'mx'}),
        _page([_filler('b')], {'modelKey': 'b'}),
        _page([_filler('c')]),
    ])

    assert _load(slot, resource) == _RESOLVED
    assert table.scan.call_count == 3


@slots
def test_model_found_only_on_the_middle_page_is_resolved(slot):
    resource, table = _resource(scan_side_effect=[
        _page([_filler('a')], {'modelKey': 'a'}),
        _page([_row('mx')], {'modelKey': 'mx'}),
        _page([_filler('c')]),
    ])

    assert _load(slot, resource) == _RESOLVED
    assert table.scan.call_count == 3


def test_resolver_receives_the_rows_of_every_page_in_order(monkeypatch):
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

    assert _load('intake', resource) == _RESOLVED
    assert seen['keys'] == ['a', 'b', 'mx']


def test_each_page_resumes_from_the_previous_last_evaluated_key():
    resource, table = _resource(scan_side_effect=[
        _page([_filler('a')], {'modelKey': 'a'}),
        _page([_filler('b')], {'modelKey': 'b'}),
        _page([_row('mx')]),
    ])

    _load('intake', resource)

    calls = table.scan.call_args_list
    assert 'ExclusiveStartKey' not in calls[0].kwargs
    assert calls[1].kwargs['ExclusiveStartKey'] == {'modelKey': 'a'}
    assert calls[2].kwargs['ExclusiveStartKey'] == {'modelKey': 'b'}


def test_scan_arguments_other_than_the_start_key_are_identical_on_every_page():
    resource, table = _resource(scan_side_effect=[
        _page([_filler('a')], {'modelKey': 'a'}),
        _page([_filler('b')], {'modelKey': 'b'}),
        _page([_row('mx')]),
    ])

    _load('intake', resource)

    rest = [
        {k: v for k, v in c.kwargs.items() if k != 'ExclusiveStartKey'}
        for c in table.scan.call_args_list
    ]
    assert len(rest) == 3
    assert rest[0] == rest[1] == rest[2]


@slots
def test_failure_on_page_two_returns_the_fallback_like_a_failure_on_page_one(slot):
    first_page_fails, _ = _resource(scan_side_effect=[RuntimeError('boom-first')])
    later_page_fails, table = _resource(scan_side_effect=[
        # The usable model is on page 1: a partial read would resolve it.
        _page([_row('mx')], {'modelKey': 'mx'}),
        RuntimeError('boom-later'),
    ])

    on_page_one = _load(slot, first_page_fails)
    on_page_two = _load(slot, later_page_fails)

    assert on_page_one == _SLOTS[slot][1]
    assert on_page_two == on_page_one
    assert table.scan.call_count == 2


@slots
def test_hitting_the_page_cap_returns_the_fallback_not_a_partial_catalogue(slot, monkeypatch):
    monkeypatch.setattr(model_config_loader, '_CATALOG_MAX_PAGES', 3)
    # The usable model is on page 1 and the key never ends.
    resource, table = _resource(scan_return=_page([_row('mx')], {'modelKey': 'again'}))

    assert _load(slot, resource) == _SLOTS[slot][1]
    assert table.scan.call_count == 3


def test_page_cap_is_bounded():
    assert 0 < model_config_loader._CATALOG_MAX_PAGES <= 1000


def test_a_truthy_non_dict_key_from_a_table_double_ends_the_scan_after_one_page():
    """A bare MagicMock page hands back a truthy non-dict key on every call."""
    cat_table = MagicMock(name='cat_table')
    cfg_table = MagicMock(name='cfg_table')
    cfg_table.get_item.return_value = _CONFIG
    resource = MagicMock(name='dynamodb_resource')
    resource.Table.side_effect = lambda name: cfg_table if name == _CFG_TABLE else cat_table

    # No scripted pages: every attribute access is a fresh MagicMock.
    assert _load('intake', resource) == _SLOTS['intake'][1]
    assert cat_table.scan.call_count == 1


@slots
def test_empty_catalogue_returns_the_fallback(slot):
    resource, table = _resource(scan_side_effect=[_page([])])

    assert _load(slot, resource) == _SLOTS[slot][1]
    assert table.scan.call_count == 1


@slots
def test_one_page_catalogue_resolves_with_a_single_scan(slot):
    resource, table = _resource(scan_side_effect=[_page([_row('mx'), _filler('a')])])

    assert _load(slot, resource) == _RESOLVED
    assert table.scan.call_count == 1
    assert table.scan.call_args.kwargs == {}
