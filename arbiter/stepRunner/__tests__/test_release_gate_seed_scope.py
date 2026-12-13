"""Release gate on the step runner path: seeded agents resolve the seed pointer (CIT-744).

The Echo Demo workflow nodes name the seeded agents by their friendly name, so
the thin name-keyed row is followed to the canonical row to read its orgId. The
real ``resolve_release`` runs against fake pointer and release tables.
"""
import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(__file__), '..'))

from unittest.mock import MagicMock, patch

import pytest

CUTOFF = '2026-05-15T00:00:00Z'
AFTER_CUTOFF = '2026-06-01T00:00:00Z'
RECORD_ID = 'rec-0001'
NAME = 'demo-echo-agent'
ALL_ORGS = 'All Organizations'
ENV = 'DEV'


@pytest.fixture(autouse=True)
def _env(monkeypatch):
    for key in ('RELEASE_DEFAULT_ORG_ID', 'REGISTRY_ENABLED', 'REGISTRY_ID'):
        monkeypatch.delenv(key, raising=False)
    monkeypatch.setenv('RELEASE_DISPATCH_ENVIRONMENT', ENV)
    monkeypatch.setenv('ENVIRONMENT_RELEASE_POINTERS_TABLE', 'pointers')
    monkeypatch.setenv('AGENT_RELEASES_TABLE', 'releases')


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


def _canonical(org=ALL_ORGS, agent_id=RECORD_ID):
    row = {'agentId': agent_id, 'registryStatus': 'APPROVED', 'createdAt': AFTER_CUTOFF}
    if org is not None:
        row['orgId'] = org
    return row


def _thin(org=ALL_ORGS):
    return {'agentId': NAME, '_canonicalRecordId': RECORD_ID, 'orgId': org}


def _pointer(org, release_id, target):
    return (f'{target}#{ENV}', org), {
        'orgId': org,
        'agentTargetId_environment': f'{target}#{ENV}',
        'releaseId': release_id,
    }


@pytest.fixture
def world(monkeypatch):
    """Seed pointers for the record id and the name; agents table rows."""
    import executor
    data = {
        'pointers': dict([
            _pointer(ALL_ORGS, 'rel-seed', RECORD_ID),
            _pointer(ALL_ORGS, 'rel-seed', NAME),
        ]),
        'releases': {
            ('rel-seed',): {'releaseId': 'rel-seed', 'orgId': ALL_ORGS},
            ('rel-own',): {
                'releaseId': 'rel-own', 'orgId': 'org-a', 'agentTargetId': RECORD_ID,
            },
        },
        'fake-agents': {},
    }
    rr_module = sys.modules[executor.resolve_release.__module__]
    monkeypatch.setattr(rr_module, '_get_resource', lambda: _Resource(data))
    return data


def _agents(world, *rows):
    world['fake-agents'] = {(row['agentId'],): row for row in rows}


def _gate(world, agent_id, org_id, mode='strict'):
    import executor
    state = MagicMock(enforcement_mode=mode, effective_at=CUTOFF)
    with patch.object(executor, 'load_governance_state', return_value=state), \
         patch.object(executor, 'resolve_release_gate_mode', return_value=mode), \
         patch.object(executor, 'AGENT_CONFIG_TABLE', 'fake-agents'), \
         patch.object(executor, '_dynamodb', _Resource(world)), \
         patch.object(executor, '_emit_release_dispatch_metric'):
        return executor._check_release_gate(agent_id, 'wf-1', 'exec-1', org_id=org_id)


class TestSeededAgentPassesThroughTheSeedPointer:
    @pytest.mark.parametrize('org', ['org-a', 'org-b'])
    def test_strict_dispatch_by_record_id_proceeds(self, world, org):
        _agents(world, _canonical())

        assert _gate(world, RECORD_ID, org) == (False, None)

    @pytest.mark.parametrize('org', ['org-a', 'org-b'])
    def test_strict_dispatch_by_friendly_name_proceeds(self, world, org):
        _agents(world, _thin(), _canonical())

        assert _gate(world, NAME, org) == (False, None)

    def test_the_lookup_names_the_agent_org_of_the_canonical_row(self, world):
        import executor
        _agents(world, _thin(), _canonical())
        state = MagicMock(enforcement_mode='strict', effective_at=CUTOFF)
        resolution = MagicMock(status=executor.ReleaseResolutionStatus.NO_POINTER, error=None)
        with patch.object(executor, 'load_governance_state', return_value=state), \
             patch.object(executor, 'resolve_release_gate_mode', return_value='strict'), \
             patch.object(executor, 'resolve_release', return_value=resolution) as resolve, \
             patch.object(executor, 'AGENT_CONFIG_TABLE', 'fake-agents'), \
             patch.object(executor, '_dynamodb', _Resource(world)), \
             patch.object(executor, '_emit_release_dispatch_metric'):
            executor._check_release_gate(NAME, 'wf-1', 'exec-1', org_id='org-a')

        assert resolve.call_args.kwargs['agent_org_id'] == ALL_ORGS
        assert resolve.call_args.kwargs['org_id'] == 'org-a'


class TestNoOtherAgentFallsBack:
    def test_a_tenant_agent_with_no_pointer_is_still_refused(self, world):
        _agents(world, _canonical(org='org-a'))

        assert _gate(world, RECORD_ID, 'org-a') == (True, 'no_release_resolvable')

    def test_a_thin_row_whose_canonical_row_is_a_tenant_row_is_still_refused(
        self, world,
    ):
        _agents(world, _thin(), _canonical(org='org-b'))

        assert _gate(world, NAME, 'org-a') == (True, 'no_release_resolvable')

    def test_a_thin_row_whose_canonical_row_is_unreadable_is_still_refused(
        self, world,
    ):
        _agents(world, _thin())

        assert _gate(world, NAME, 'org-a') == (True, 'no_release_resolvable')

    def test_an_agent_that_is_not_in_the_table_is_still_refused(self, world):
        _agents(world)

        assert _gate(world, RECORD_ID, 'org-a') == (True, 'no_release_resolvable')

    def test_a_failed_agents_table_read_is_refused(self, world):
        import executor
        broken = MagicMock()
        broken.Table.return_value.get_item.side_effect = RuntimeError('throttled')
        state = MagicMock(enforcement_mode='strict', effective_at=CUTOFF)
        with patch.object(executor, 'load_governance_state', return_value=state), \
             patch.object(executor, 'resolve_release_gate_mode', return_value='strict'), \
             patch.object(executor, 'AGENT_CONFIG_TABLE', 'fake-agents'), \
             patch.object(executor, '_dynamodb', broken), \
             patch.object(executor, '_emit_release_dispatch_metric'):
            result = executor._check_release_gate(RECORD_ID, 'wf-1', 'exec-1', org_id='org-a')

        assert result == (True, 'no_release_resolvable')

    def test_a_seeded_agent_with_no_seed_pointer_is_refused(self, world):
        _agents(world, _canonical())
        world['pointers'].clear()

        assert _gate(world, RECORD_ID, 'org-a') == (True, 'no_release_resolvable')

    def test_an_execution_with_no_organisation_is_still_refused(self, world):
        _agents(world, _canonical())

        assert _gate(world, RECORD_ID, None) == (True, 'release_org_unconfigured')


class TestTheOrganisationsOwnPointerWins:
    def test_the_own_pointer_resolves_before_the_seed_pointer(self, world):
        import executor
        _agents(world, _canonical())
        world['pointers'].update([_pointer('org-a', 'rel-own', RECORD_ID)])
        seen = []
        real = executor.resolve_release

        def spy(**kwargs):
            result = real(**kwargs)
            seen.append(result.resolved_release_id)
            return result

        state = MagicMock(enforcement_mode='strict', effective_at=CUTOFF)
        with patch.object(executor, 'load_governance_state', return_value=state), \
             patch.object(executor, 'resolve_release_gate_mode', return_value='strict'), \
             patch.object(executor, 'resolve_release', side_effect=spy), \
             patch.object(executor, 'AGENT_CONFIG_TABLE', 'fake-agents'), \
             patch.object(executor, '_dynamodb', _Resource(world)), \
             patch.object(executor, '_emit_release_dispatch_metric'):
            result = executor._check_release_gate(RECORD_ID, 'wf-1', 'exec-1', org_id='org-a')

        assert result == (False, None)
        assert seen == ['rel-own']
