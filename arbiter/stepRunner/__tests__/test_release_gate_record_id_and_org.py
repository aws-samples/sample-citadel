"""Release gate on the step runner path: createdAt by record id, pointers by org (CIT-713).

``_resolve_agent_created_at`` used to ask the registry for a record whose id was
the node's ``agentId`` (and only when REGISTRY_ENABLED was set), so it returned
None, the None grandfathered every agent, and a strict NO_POINTER dispatch never
refused. The gate also read the pointers of ``RELEASE_DEFAULT_ORG_ID`` for every
tenant. These tests leave ``_resolve_agent_created_at`` unpatched and run the
real ``resolve_release`` against a fake pointer table.
"""
import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(__file__), '..'))

from unittest.mock import MagicMock, patch

import pytest

CUTOFF = '2026-05-15T00:00:00Z'
BEFORE_CUTOFF = '2026-01-01T00:00:00Z'
AFTER_CUTOFF = '2026-06-01T00:00:00Z'
RECORD_ID = 'rec-0001'


@pytest.fixture(autouse=True)
def _env(monkeypatch):
    for key in ('RELEASE_DEFAULT_ORG_ID', 'REGISTRY_ENABLED', 'REGISTRY_ID',
                'ENVIRONMENT_RELEASE_POINTERS_TABLE', 'AGENT_RELEASES_TABLE'):
        monkeypatch.delenv(key, raising=False)
    monkeypatch.setenv('RELEASE_DISPATCH_ENVIRONMENT', 'PROD')


class _Table:
    def __init__(self, rows):
        self._rows = rows

    def get_item(self, Key):
        key = tuple(Key[k] for k in sorted(Key))
        return {'Item': self._rows[key]} if key in self._rows else {}


class _Resource:
    def __init__(self, tables):
        self._tables = tables

    def Table(self, name):
        return _Table(self._tables.get(name, {}))


def _agents_table(rows):
    """Agents table keyed by agentId."""
    return _Resource({'fake-agents': {(row['agentId'],): row for row in rows}})


def _gate(rows, mode='strict', agent_id=RECORD_ID, org_id='org-a', cutoff=CUTOFF,
          resolution=None):
    """Run _check_release_gate against a fake agents table; returns (result, resolve mock)."""
    import executor
    resolution = resolution or MagicMock(
        status=executor.ReleaseResolutionStatus.NO_POINTER, error=None,
    )
    state = MagicMock(enforcement_mode=mode, effective_at=cutoff)
    with patch.object(executor, 'load_governance_state', return_value=state), \
         patch.object(executor, 'resolve_release_gate_mode', return_value=mode), \
         patch.object(executor, 'resolve_release', return_value=resolution) as resolve, \
         patch.object(executor, 'AGENT_CONFIG_TABLE', 'fake-agents'), \
         patch.object(executor, '_dynamodb', _agents_table(rows)), \
         patch.object(executor, '_emit_release_dispatch_metric'):
        result = executor._check_release_gate(agent_id, 'wf-1', 'exec-1', org_id=org_id)
    return result, resolve


def _row(created_at=AFTER_CUTOFF, agent_id=RECORD_ID):
    row = {'agentId': agent_id, 'registryStatus': 'APPROVED'}
    if created_at is not None:
        row['createdAt'] = created_at
    return row


class TestCreatedAtComesFromTheStoredAgentRow:
    def test_strict_agent_created_after_cutoff_with_no_pointer_is_refused(self):
        result, _ = _gate([_row(AFTER_CUTOFF)])

        assert result == (True, 'no_release_resolvable')

    def test_strict_agent_created_before_cutoff_with_no_pointer_is_grandfathered(self):
        result, _ = _gate([_row(BEFORE_CUTOFF)])

        assert result == (False, None)

    def test_strict_agent_created_exactly_at_cutoff_is_refused(self):
        result, _ = _gate([_row(CUTOFF)])

        assert result == (True, 'no_release_resolvable')

    def test_strict_agent_with_no_created_at_is_refused_not_grandfathered(self, caplog):
        with caplog.at_level('ERROR'):
            result, _ = _gate([_row(None)])

        assert result == (True, 'no_release_resolvable')
        assert 'grandfather_reason=created_at_unresolved' in caplog.text

    def test_strict_agent_missing_from_the_agents_table_is_refused(self):
        result, _ = _gate([])

        assert result == (True, 'no_release_resolvable')

    @pytest.mark.parametrize('mode', ['permissive', 'shadow'])
    def test_non_strict_agent_with_no_created_at_still_dispatches(self, mode):
        result, _ = _gate([_row(None)], mode=mode)

        assert result == (False, None)

    def test_thin_pointer_row_takes_created_at_from_the_canonical_record(self):
        pointer = {'agentId': 'demo-echo-agent', '_canonicalRecordId': RECORD_ID,
                   'registryStatus': 'APPROVED'}
        result, _ = _gate([pointer, _row(BEFORE_CUTOFF)], agent_id='demo-echo-agent')

        assert result == (False, None)

    def test_thin_pointer_row_whose_canonical_record_is_after_cutoff_is_refused(self):
        pointer = {'agentId': 'demo-echo-agent', '_canonicalRecordId': RECORD_ID,
                   'registryStatus': 'APPROVED'}
        result, _ = _gate([pointer, _row(AFTER_CUTOFF)], agent_id='demo-echo-agent')

        assert result == (True, 'no_release_resolvable')

    def test_a_failed_agents_table_read_is_treated_as_unreadable_and_refused(self):
        import executor
        broken = MagicMock()
        broken.Table.return_value.get_item.side_effect = RuntimeError('throttled')
        state = MagicMock(enforcement_mode='strict', effective_at=CUTOFF)
        resolution = MagicMock(status=executor.ReleaseResolutionStatus.NO_POINTER, error=None)
        with patch.object(executor, 'load_governance_state', return_value=state), \
             patch.object(executor, 'resolve_release_gate_mode', return_value='strict'), \
             patch.object(executor, 'resolve_release', return_value=resolution), \
             patch.object(executor, 'AGENT_CONFIG_TABLE', 'fake-agents'), \
             patch.object(executor, '_dynamodb', broken), \
             patch.object(executor, '_emit_release_dispatch_metric'):
            result = executor._check_release_gate(RECORD_ID, 'wf-1', 'exec-1', org_id='org-a')

        assert result == (True, 'no_release_resolvable')


class TestPointersAreReadForTheDispatchOrganisation:
    def test_resolve_release_gets_the_execution_org(self, monkeypatch):
        monkeypatch.setenv('RELEASE_DEFAULT_ORG_ID', 'Default')
        _, resolve = _gate([_row(BEFORE_CUTOFF)], org_id='org-b')

        assert resolve.call_args.kwargs['org_id'] == 'org-b'
        assert resolve.call_args.kwargs['agent_target_id'] == RECORD_ID

    def test_strict_execution_with_no_organisation_is_refused_without_a_lookup(self, monkeypatch):
        monkeypatch.setenv('RELEASE_DEFAULT_ORG_ID', 'Default')
        result, resolve = _gate([_row(BEFORE_CUTOFF)], org_id=None)

        assert result == (True, 'release_org_unconfigured')
        resolve.assert_not_called()

    def test_shadow_execution_with_no_organisation_proceeds_without_a_lookup(self, monkeypatch):
        monkeypatch.setenv('RELEASE_DEFAULT_ORG_ID', 'Default')
        result, resolve = _gate([_row(BEFORE_CUTOFF)], mode='shadow', org_id=None)

        assert result == (False, None)
        resolve.assert_not_called()


@pytest.fixture
def pointer_tables(monkeypatch):
    """A pointer written for org-a / RECORD_ID / PROD, plus its release row."""
    import executor
    monkeypatch.setenv('ENVIRONMENT_RELEASE_POINTERS_TABLE', 'pointers')
    monkeypatch.setenv('AGENT_RELEASES_TABLE', 'releases')
    tables = {
        'pointers': {
            (f'{RECORD_ID}#PROD', 'org-a'): {
                'orgId': 'org-a',
                'agentTargetId_environment': f'{RECORD_ID}#PROD',
                'releaseId': 'rel-1',
            },
        },
        'releases': {
            ('rel-1',): {'releaseId': 'rel-1', 'orgId': 'org-a', 'agentTargetId': RECORD_ID},
        },
    }
    rr_module = sys.modules[executor.resolve_release.__module__]
    monkeypatch.setattr(rr_module, '_get_resource', lambda: _Resource(tables))
    return tables


def _gate_with_real_resolver(org_id, rows=None, mode='strict'):
    import executor
    state = MagicMock(enforcement_mode=mode, effective_at=CUTOFF)
    with patch.object(executor, 'load_governance_state', return_value=state), \
         patch.object(executor, 'resolve_release_gate_mode', return_value=mode), \
         patch.object(executor, 'AGENT_CONFIG_TABLE', 'fake-agents'), \
         patch.object(executor, '_dynamodb', _agents_table(rows or [_row(AFTER_CUTOFF)])), \
         patch.object(executor, '_emit_release_dispatch_metric'):
        return executor._check_release_gate(RECORD_ID, 'wf-1', 'exec-1', org_id=org_id)


class TestPointerWrittenForOneOrgDoesNotResolveForAnother:
    def test_the_owning_org_resolves_the_pointer_and_dispatches(self, pointer_tables):
        assert _gate_with_real_resolver('org-a') == (False, None)

    def test_another_org_does_not_see_the_pointer_and_is_refused(self, pointer_tables):
        assert _gate_with_real_resolver('org-b') == (True, 'no_release_resolvable')

    def test_another_org_does_not_see_the_pointer_even_when_it_is_the_default_org(
        self, pointer_tables, monkeypatch,
    ):
        monkeypatch.setenv('RELEASE_DEFAULT_ORG_ID', 'org-a')

        assert _gate_with_real_resolver('org-b') == (True, 'no_release_resolvable')
