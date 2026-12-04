"""Approval policy loader (CIT-031): real boto3 against moto.

Env ``APPROVAL_POLICIES_TABLE`` unset means the policy phase is skipped
(``None``), exactly today's behaviour.  A set table is read by org (partition
key ``orgId``); an unreadable table raises so the caller can fail closed.
"""

from __future__ import annotations

import os
import sys

import boto3
import pytest

try:
    from moto import mock_aws
except ImportError:  # pragma: no cover
    pytest.skip('moto not installed', allow_module_level=True)

_PROJECT_ROOT = os.path.abspath(
    os.path.join(os.path.dirname(__file__), '..', '..', '..')
)
if _PROJECT_ROOT not in sys.path:
    sys.path.insert(0, _PROJECT_ROOT)

from arbiter.governance import approval_policy as ap  # noqa: E402
from arbiter.governance import approval_policy_store as store  # noqa: E402

TABLE = 'citadel-approval-policies-moto'


def _row(org, policy_id, **over):
    item = {
        'orgId': org,
        'policyId': policy_id,
        'version': 1,
        'enabled': True,
        'priority': 500,
        'selector': {'agentId': '*', 'toolName': 'aws_s3_*', 'riskClass': '*'},
        'action': 'require_approval',
    }
    item.update(over)
    return item


@pytest.fixture
def resource(monkeypatch):
    monkeypatch.setenv(store.TABLE_ENV, TABLE)
    with mock_aws():
        res = boto3.Session(region_name='us-east-1').resource('dynamodb')
        res.create_table(
            TableName=TABLE,
            KeySchema=[
                {'AttributeName': 'orgId', 'KeyType': 'HASH'},
                {'AttributeName': 'policyId', 'KeyType': 'RANGE'},
            ],
            AttributeDefinitions=[
                {'AttributeName': 'orgId', 'AttributeType': 'S'},
                {'AttributeName': 'policyId', 'AttributeType': 'S'},
            ],
            BillingMode='PAY_PER_REQUEST',
        )
        monkeypatch.setattr(store, '_get_dynamodb_resource', lambda: res)
        store.reset_cache_for_test()
        try:
            yield res
        finally:
            store.reset_cache_for_test()


class TestEnvUnset:
    def test_unset_env_skips_the_phase(self, monkeypatch):
        monkeypatch.delenv(store.TABLE_ENV, raising=False)
        assert store.load_org_policies('org-1') is None

    def test_blank_env_skips_the_phase(self, monkeypatch):
        monkeypatch.setenv(store.TABLE_ENV, '   ')
        assert store.load_org_policies('org-1') is None

    def test_enabled_reflects_the_env(self, monkeypatch):
        monkeypatch.delenv(store.TABLE_ENV, raising=False)
        assert store.policies_enabled() is False
        monkeypatch.setenv(store.TABLE_ENV, TABLE)
        assert store.policies_enabled() is True


class TestLoad:
    def test_returns_only_the_callers_org_as_plain_dicts(self, resource):
        t = resource.Table(TABLE)
        t.put_item(Item=_row('org-1', 'a'))
        t.put_item(Item=_row('org-1', 'b', action='deny'))
        t.put_item(Item=_row('org-2', 'c'))
        rows = store.load_org_policies('org-1')
        assert sorted(r['policyId'] for r in rows) == ['a', 'b']
        assert all(r['orgId'] == 'org-1' for r in rows)
        assert all(
            isinstance(r['version'], int) for r in rows
        )  # no Decimals in the snapshot
        parsed, rejected = ap.parse_policies(rows)
        assert len(parsed) == 2 and rejected == 0

    def test_empty_table_is_an_empty_list_not_a_skip(self, resource):
        assert store.load_org_policies('org-1') == []

    def test_malformed_rows_are_dropped(self, resource):
        t = resource.Table(TABLE)
        t.put_item(Item=_row('org-1', 'good'))
        t.put_item(Item=_row('org-1', 'bad', action='allow'))
        assert [r['policyId'] for r in store.load_org_policies('org-1')] == ['good']

    def test_missing_org_yields_no_policies(self, resource):
        resource.Table(TABLE).put_item(Item=_row('org-1', 'a'))
        assert store.load_org_policies('') == []
        assert store.load_org_policies(None) == []

    def test_pagination_collects_every_row(self, resource, monkeypatch):
        t = resource.Table(TABLE)
        for i in range(5):
            t.put_item(
                Item=_row('org-1', f'p{i}', pad='x' * 300_000)
            )  # > 1 MB: several pages
        pages = []

        class SpyTable:
            def __init__(self, inner):
                self._inner = inner

            def query(self, **kw):
                pages.append(kw)
                return self._inner.query(**kw)

        class SpyResource:
            def Table(self, name):  # noqa: N802 — boto3 naming
                return SpyTable(resource.Table(name))

        monkeypatch.setattr(store, '_get_dynamodb_resource', lambda: SpyResource())
        assert len(store.load_org_policies('org-1')) == 5
        assert len(pages) > 1

    def test_more_rows_than_the_cap_is_an_error_not_a_truncation(
        self, resource, monkeypatch
    ):
        t = resource.Table(TABLE)
        for i in range(5):
            t.put_item(Item=_row('org-1', f'p{i}'))
        monkeypatch.setattr(store, 'MAX_POLICIES_PER_ORG', 3)
        with pytest.raises(store.ApprovalPolicyLoadError):
            store.load_org_policies('org-1')

    def test_an_unreadable_table_raises(self, resource, monkeypatch):
        monkeypatch.setenv(store.TABLE_ENV, 'no-such-table')
        with pytest.raises(store.ApprovalPolicyLoadError):
            store.load_org_policies('org-1')


class TestCache:
    def test_second_load_inside_the_ttl_does_not_hit_the_table(
        self, resource, monkeypatch
    ):
        t = resource.Table(TABLE)
        t.put_item(Item=_row('org-1', 'a'))
        assert len(store.load_org_policies('org-1')) == 1
        t.put_item(Item=_row('org-1', 'b'))
        assert len(store.load_org_policies('org-1')) == 1

    def test_force_reload_bypasses_the_cache(self, resource):
        t = resource.Table(TABLE)
        t.put_item(Item=_row('org-1', 'a'))
        store.load_org_policies('org-1')
        t.put_item(Item=_row('org-1', 'b'))
        assert len(store.load_org_policies('org-1', force_reload=True)) == 2

    def test_the_cache_expires(self, resource, monkeypatch):
        t = resource.Table(TABLE)
        t.put_item(Item=_row('org-1', 'a'))
        clock = [1000.0]
        monkeypatch.setattr(store, '_now', lambda: clock[0])
        store.load_org_policies('org-1')
        t.put_item(Item=_row('org-1', 'b'))
        clock[0] += store.CACHE_TTL_SECONDS + 1
        assert len(store.load_org_policies('org-1')) == 2

    def test_orgs_never_share_a_cache_entry(self, resource):
        t = resource.Table(TABLE)
        t.put_item(Item=_row('org-1', 'a'))
        t.put_item(Item=_row('org-2', 'b'))
        assert [r['policyId'] for r in store.load_org_policies('org-1')] == ['a']
        assert [r['policyId'] for r in store.load_org_policies('org-2')] == ['b']

    def test_a_failed_load_is_not_cached(self, resource, monkeypatch):
        monkeypatch.setenv(store.TABLE_ENV, 'no-such-table')
        with pytest.raises(store.ApprovalPolicyLoadError):
            store.load_org_policies('org-1')
        monkeypatch.setenv(store.TABLE_ENV, TABLE)
        resource.Table(TABLE).put_item(Item=_row('org-1', 'a'))
        assert len(store.load_org_policies('org-1')) == 1
