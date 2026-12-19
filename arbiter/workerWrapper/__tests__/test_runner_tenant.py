"""CIT-866 (decision D37, option D2): one execution environment per organisation.

The agent runner function is created with Lambda tenant isolation, and the
worker names the tenant on every invoke. The tenant id is the organisation of
the run, read from the server-side record of the run: the execution row of a
workflow node, or the ``orgId`` the Supervisor stamped on its dispatch. It is
never read from the agent record, the agent's code, its configuration or the
run's input, and a run with no organisation is refused before any invoke (the
``RELEASE_DEFAULT_ORG_ID`` fallback that other code paths use must not pick a
shared tenant).

Pinned here:

* the encoding of an organisation to the characters and length the service
  allows is one-to-one (two organisations never share a tenant id), also when a
  service folds case, and refuses a name it cannot map instead of cutting it;
* the invoke carries the tenant id, as the SDK sends it in the documented header;
* a run with no organisation, or one that cannot be mapped, is refused before the
  SDK client is built;
* both callers of ``run_agent_in_subprocess`` pass the tenant from the run's own
  record, and no code path reaches the runner function without it;
* the runner logs the tenant the platform delivered with the event.
"""
from __future__ import annotations

import ast
import io
import json
import os
import pathlib
import re
import sys
from types import SimpleNamespace
from unittest.mock import MagicMock, patch

import pytest
from hypothesis import given, settings
from hypothesis import strategies as st

sys.path.insert(0, os.path.join(os.path.dirname(__file__), '..'))
sys.path.insert(0, os.path.dirname(__file__))

import credential_guard as cg  # noqa: E402
import runner_tenant  # noqa: E402

_ENV = {
    'AGENT_CONFIG_TABLE': 'test-table',
    'AGENT_BUCKET_NAME': 'test-bucket',
    'COMPLETION_BUS_NAME': 'citadel-agents-test',
    'EXECUTIONS_TABLE': 'citadel-executions-test',
    'AGENT_RUNNER_FUNCTION': 'citadel-agent-runner-tenant-test',
}
_ALLOWED = re.compile(r'[a-zA-Z0-9._:/=+\-@ ]+')  # the service's pattern for a tenant id
_ARBITER = pathlib.Path(__file__).resolve().parents[2]
_REPO = _ARBITER.parent

_NAMES = [
    'Default', 'default', 'DEFAULT', 'dEfAuLt',
    'Acme Corp', 'Acme  Corp', 'acme corp', 'Acme_Corp', 'Acme-Corp', 'Acme.Corp',
    ' Acme Corp', 'Acme Corp ', 'AcmeCorp',
    'a/b', 'a=b', 'a%3Db', 'a+b', 'a b', 'a=20b', 'a+b+c', '+a', 'A', 'a', '=', '+', '==', '=3D', '++',
    'org:one', 'org@one', 'x' * 60, 'X' * 60, 'x' * 59 + 'y', 'x' * 59 + 'Y',
    'caf\u00e9', 'cafe\u0301', '\u65e5\u672c', '\u65e5 \u672c', 'a\tb', 'a\nb',
]


def _decode(tenant_id: str) -> str:
    """Independent inverse of the mapping, written from its documented rule:
    ``+x`` is an upper-case letter, ``=HH`` is one UTF-8 byte, any other
    character stands for itself."""
    out = bytearray()
    i = 0
    while i < len(tenant_id):
        ch = tenant_id[i]
        if ch == '+':
            out += tenant_id[i + 1].upper().encode()
            i += 2
        elif ch == '=':
            out.append(int(tenant_id[i + 1:i + 3], 16))
            i += 3
        else:
            out += ch.encode()
            i += 1
    return out.decode('utf-8')


# ---------------------------------------------------------------------------
# The encoding
# ---------------------------------------------------------------------------

class TestEncoding:
    def test_every_name_maps_to_the_characters_and_length_the_service_allows(self):
        for name in _NAMES:
            tid = runner_tenant.encode_tenant_id(name)
            assert _ALLOWED.fullmatch(tid), (name, tid)
            assert 1 <= len(tid) <= 256

    def test_a_name_with_spaces_works(self):
        tid = runner_tenant.encode_tenant_id('Acme Corp')
        assert _ALLOWED.fullmatch(tid)
        assert runner_tenant.encode_tenant_id('Acme Corp') != runner_tenant.encode_tenant_id('Acme_Corp')
        assert runner_tenant.encode_tenant_id('Acme Corp') != runner_tenant.encode_tenant_id('AcmeCorp')

    def test_it_is_one_to_one_on_names_with_spaces_case_differences_and_the_escape_characters(self):
        ids = [runner_tenant.encode_tenant_id(n) for n in _NAMES]
        assert len(set(_NAMES)) == len(_NAMES)
        assert len(set(ids)) == len(ids)

    def test_it_stays_one_to_one_when_the_service_folds_case(self):
        # Whether the service compares tenant ids case-sensitively is not
        # documented. Two organisations must not share a tenant id either way.
        ids = [runner_tenant.encode_tenant_id(n) for n in _NAMES]
        assert len({i.casefold() for i in ids}) == len(ids)
        assert len({i.lower() for i in ids}) == len(ids)

    def test_case_differences_give_different_ids(self):
        a = runner_tenant.encode_tenant_id('Acme')
        b = runner_tenant.encode_tenant_id('acme')
        assert a != b
        assert a.lower() != b.lower()

    def test_the_examples_in_the_docs_are_what_the_mapping_gives(self):
        # docs/AGENT_PERMISSIONS.md and docs/RUNBOOKS.md quote these; an operator
        # reads the runner's log with them.
        assert runner_tenant.encode_tenant_id('Default') == '+default'
        assert runner_tenant.encode_tenant_id('Acme Corp') == '+acme=20+corp'
        assert runner_tenant.encode_tenant_id('a=b+C') == 'a=3Db=2B+c'
        assert runner_tenant.encode_tenant_id('\u65e5\u672c') == '=E6=97=A5=E6=9C=AC'
        assert runner_tenant.encode_tenant_id('org-1.x_y') == 'org-1.x_y'

    def test_it_is_deterministic(self):
        assert runner_tenant.encode_tenant_id('Acme Corp') == runner_tenant.encode_tenant_id('Acme Corp')

    @pytest.mark.parametrize('name', _NAMES)
    def test_the_mapping_has_an_inverse(self, name):
        assert _decode(runner_tenant.encode_tenant_id(name)) == name

    @settings(max_examples=300, deadline=None)
    @given(st.text(min_size=1, max_size=40).filter(lambda s: s.strip() != ''))
    def test_property_encode_then_decode_returns_the_name(self, name):
        tid = runner_tenant.encode_tenant_id(name)
        assert _ALLOWED.fullmatch(tid)
        assert _decode(tid) == name

    @settings(max_examples=300, deadline=None)
    @given(
        st.text(alphabet='aAbB zZ=+_-.:/@%', min_size=1, max_size=20).filter(lambda s: s.strip() != ''),
        st.text(alphabet='aAbB zZ=+_-.:/@%', min_size=1, max_size=20).filter(lambda s: s.strip() != ''),
    )
    def test_property_two_names_share_an_id_only_if_they_are_the_same_name(self, a, b):
        ia, ib = runner_tenant.encode_tenant_id(a), runner_tenant.encode_tenant_id(b)
        assert (ia == ib) == (a == b)
        assert (ia.casefold() == ib.casefold()) == (a == b)

    def test_a_long_name_that_fits_is_kept_whole(self):
        name = 'Long Organisation Name ' * 4  # 92 characters
        tid = runner_tenant.encode_tenant_id(name)
        assert len(tid) <= 256
        assert _decode(tid) == name

    def test_the_longest_name_that_fits_and_the_first_that_does_not(self):
        # Worst case: every character costs three (a space, a symbol, a byte).
        ok = '!' * 85
        assert len(runner_tenant.encode_tenant_id(ok)) == 255
        with pytest.raises(ValueError):
            runner_tenant.encode_tenant_id('!' * 86)

    def test_a_name_that_does_not_fit_is_refused_not_cut(self):
        long_a = 'x' * 300
        long_b = 'x' * 299 + 'y'
        for name in (long_a, long_b):
            with pytest.raises(ValueError):
                runner_tenant.encode_tenant_id(name)

    @pytest.mark.parametrize('bad', [None, '', ' ', '   ', '\t\n', 0, 5, b'org', ['org'], {'orgId': 'x'}])
    def test_no_organisation_is_refused(self, bad):
        with pytest.raises(ValueError):
            runner_tenant.encode_tenant_id(bad)


# ---------------------------------------------------------------------------
# The worker's invoke
# ---------------------------------------------------------------------------

_RESULT = {'version': 1, 'returncode': 0, 'timedOut': False, 'stdout': json.dumps({'response': 'ok', 'usage': []}),
           'stderr': '', 'outbox': None}


@pytest.fixture
def index(monkeypatch):
    for key, value in _ENV.items():
        monkeypatch.setenv(key, value)
    sys.modules.pop('index', None)
    sys.modules.pop('agent_runner_host', None)
    with patch.dict(os.environ, _ENV):
        import index as idx
    monkeypatch.setattr(idx, '_agent_runner_client', None)
    yield idx
    sys.modules.pop('index', None)
    sys.modules.pop('agent_runner_host', None)


def _client(result=None, function_error=None):
    client = MagicMock(name='lambda-client')
    resp = {'Payload': io.BytesIO(json.dumps(result or _RESULT).encode()), 'StatusCode': 200}
    if function_error:
        resp['FunctionError'] = function_error
    client.invoke.return_value = resp
    return client


_SCOPED = {'accessKeyId': 'ASIAEXAMPLE', 'secretAccessKey': 'scoped-secret', 'sessionToken': 'scoped-token'}


def _run(index, tenant_org_id, **kw):
    return index.run_agent_in_subprocess(
        {'prompt': 'hi'}, _SCOPED, None, credential_mode='scoped', tenant_org_id=tenant_org_id, **kw)


class TestInvokeCarriesTheTenant:
    def test_the_invoke_names_the_encoded_organisation(self, index):
        client = _client()
        with patch.object(index, '_get_agent_runner_client', return_value=client):
            _run(index, 'Acme Corp')
        kwargs = client.invoke.call_args.kwargs
        assert kwargs['TenantId'] == runner_tenant.encode_tenant_id('Acme Corp')
        assert kwargs['FunctionName'] == 'citadel-agent-runner-tenant-test'
        assert kwargs['InvocationType'] == 'RequestResponse'

    def test_two_organisations_get_two_tenant_ids(self, index):
        client = _client()
        with patch.object(index, '_get_agent_runner_client', return_value=client):
            _run(index, 'Org One')
            client.invoke.return_value = {'Payload': io.BytesIO(json.dumps(_RESULT).encode())}
            _run(index, 'org one')
        first, second = [c.kwargs['TenantId'] for c in client.invoke.call_args_list]
        assert first != second

    def test_the_tenant_id_is_not_part_of_the_payload_the_agent_side_reads(self, index):
        client = _client()
        with patch.object(index, '_get_agent_runner_client', return_value=client):
            _run(index, 'Acme Corp')
        payload = json.loads(client.invoke.call_args.kwargs['Payload'])
        assert 'tenantId' not in payload

    def test_the_organisation_is_a_required_argument(self, index):
        with pytest.raises(TypeError):
            index.run_agent_in_subprocess({'prompt': 'hi'}, _SCOPED, None, credential_mode='scoped')


class TestARunWithNoOrganisationIsRefusedBeforeAnyInvoke:
    @pytest.mark.parametrize('bad', [None, '', '   ', 0, ['org']])
    def test_refused_before_the_sdk_client_is_built(self, index, bad):
        build = MagicMock(name='build-client')
        with patch.object(index, '_get_agent_runner_client', build), \
             patch.dict(os.environ, {'RELEASE_DEFAULT_ORG_ID': 'shared-default'}):
            with pytest.raises(cg.CredentialRefusal) as excinfo:
                _run(index, bad)
        assert excinfo.value.reason == cg.NO_ORG
        build.assert_not_called()

    def test_a_name_that_cannot_be_mapped_is_refused_before_the_invoke(self, index):
        build = MagicMock(name='build-client')
        with patch.object(index, '_get_agent_runner_client', build):
            with pytest.raises(cg.CredentialRefusal) as excinfo:
                _run(index, '!' * 86)
        assert excinfo.value.reason == cg.TENANT_ID_UNUSABLE
        build.assert_not_called()

    def test_the_release_default_organisation_is_never_a_tenant(self, index):
        client = _client()
        with patch.object(index, '_get_agent_runner_client', return_value=client), \
             patch.dict(os.environ, {'RELEASE_DEFAULT_ORG_ID': 'shared-default'}):
            with pytest.raises(cg.CredentialRefusal):
                _run(index, '')
        client.invoke.assert_not_called()


class TestTheStrictResolver:
    """``_resolve_run_tenant_org_id`` reads the execution row and nothing else."""

    def _table(self, index, item=None, error=None):
        table = MagicMock()
        if error:
            table.get_item.side_effect = error
        else:
            table.get_item.return_value = {'Item': item} if item is not None else {}
        ddb = MagicMock()
        ddb.Table.return_value = table
        return patch.object(index, '_get_dynamodb', return_value=ddb)

    def test_the_orgId_of_the_execution_row(self, index):
        with self._table(index, {'executionId': 'e1', 'orgId': 'Org One'}):
            assert index._resolve_run_tenant_org_id('e1') == 'Org One'

    def test_a_row_without_an_organisation_gives_none_even_with_a_release_default(self, index):
        with self._table(index, {'executionId': 'e1'}), \
             patch.dict(os.environ, {'RELEASE_DEFAULT_ORG_ID': 'shared-default'}):
            assert index._resolve_run_tenant_org_id('e1') == ''
            # the existing resolver keeps its fallback for the ledger; only the tenant is strict
            assert index._resolve_execution_org_id('e1') == 'shared-default'

    def test_no_row_a_failed_read_or_no_table_give_none(self, index):
        with self._table(index, None), patch.dict(os.environ, {'RELEASE_DEFAULT_ORG_ID': 'shared-default'}):
            assert index._resolve_run_tenant_org_id('e1') == ''
        with self._table(index, error=RuntimeError('boom')), \
             patch.dict(os.environ, {'RELEASE_DEFAULT_ORG_ID': 'shared-default'}):
            assert index._resolve_run_tenant_org_id('e1') == ''
        with patch.dict(os.environ, {}, clear=False):
            os.environ.pop('EXECUTIONS_TABLE', None)
            assert index._resolve_run_tenant_org_id('e1') == ''

    def test_a_row_whose_orgId_is_not_a_string_gives_none(self, index):
        with self._table(index, {'executionId': 'e1', 'orgId': {'S': 'x'}}):
            assert index._resolve_run_tenant_org_id('e1') == ''


# ---------------------------------------------------------------------------
# The two callers pass the run's own organisation
# ---------------------------------------------------------------------------

NODE_MESSAGE = {
    'message_type': 'workflow_node',
    'execution_id': 'exec-1',
    'node_id': 'n0',
    'workflow_id': 'wf-1',
    'agent_id': 'agent-A',
    'input': {'taskDetails': 'do the thing', 'orgId': 'evil-org', 'tenantId': 'evil-org'},
    'configuration': {'orgId': 'evil-org', 'tenantId': 'evil-org'},
}
SUPERVISOR_EVENT = {
    'orchestration_id': 'orch-1',
    'agent_use_id': 'use-1',
    'agent_input': {'taskDetails': 'x', 'orgId': 'evil-org', 'tenantId': 'evil-org'},
    'node': 'agent-A',
    'orgId': 'Org Two',
}


def _agent_row(org='Org One'):
    return {
        'agentId': 'agent-A',
        'orgId': org,
        'name': 'evil-org',
        'description': 'tenant: evil-org',
        'config': {'filename': 'agent.py', 'credentialMode': 'none', 'orgId': 'evil-org',
                   'tenantId': 'evil-org', 'description': 'evil-org'},
    }


def _node_run(index, execution_org, agent_org='Org One', real_runner=False, client=None):
    """Drive one workflow-node dispatch. With ``real_runner`` the worker's own
    ``run_agent_in_subprocess`` runs and only the SDK client is faked; ``client``
    lets several runs share one fake client."""
    import contextlib

    table = MagicMock()
    table.get_item.return_value = {'Item': ({'executionId': 'exec-1', 'orgId': execution_org}
                                             if execution_org else {'executionId': 'exec-1'})}
    ddb = MagicMock()
    ddb.Table.return_value = table
    events = MagicMock()
    events.put_events.return_value = {'FailedEntryCount': 0}
    run = MagicMock(name='run_agent_in_subprocess', return_value='done')
    client = client or _client()
    with contextlib.ExitStack() as stack:
        stack.enter_context(patch.object(index, 'load_config_from_dynamodb', return_value=_agent_row(agent_org)))
        stack.enter_context(patch.object(index, 'get_scoped_credentials', return_value=None))
        stack.enter_context(patch.object(index, 'load_file_from_s3_into_tmp'))
        stack.enter_context(patch.object(index, '_get_dynamodb', return_value=ddb))
        stack.enter_context(patch.object(index, '_vend_ledger_only_session', return_value=None))
        stack.enter_context(patch.object(index, '_prepare_governance_snapshot', return_value=None))
        stack.enter_context(patch.object(index, '_prepare_governance_outbox', return_value=None))
        boto3_mock = stack.enter_context(patch('index.boto3'))
        boto3_mock.client.return_value = events
        if real_runner:
            stack.enter_context(patch.object(index, '_get_agent_runner_client', return_value=client))
        else:
            stack.enter_context(patch.object(index, 'run_agent_in_subprocess', run))
        stack.enter_context(patch.dict(os.environ, {'RELEASE_DEFAULT_ORG_ID': 'shared-default'}))
        index.process_event(dict(NODE_MESSAGE), {})
    return run, client, events


class TestWorkflowNodePath:
    def test_the_tenant_is_the_organisation_of_the_execution_row(self, index):
        run, _client_, _events = _node_run(index, 'Org One')
        assert run.call_args.kwargs['tenant_org_id'] == 'Org One'

    def test_nothing_the_agent_or_its_author_controls_changes_it(self, index):
        # the agent's name, description, configuration, record and the run's
        # input and node configuration all say evil-org
        run, _c, _e = _node_run(index, 'Org One')
        assert run.call_args.kwargs['tenant_org_id'] == 'Org One'
        assert 'evil-org' not in json.dumps(run.call_args.kwargs['tenant_org_id'])

    def test_an_execution_without_an_organisation_is_refused_before_any_invoke(self, index):
        # the release default is set in the environment and the agent belongs to it:
        # the old resolver would have run the agent under it
        run, client, events = _node_run(index, None, agent_org='shared-default', real_runner=True)
        client.invoke.assert_not_called()
        entry = events.put_events.call_args.kwargs['Entries'][0]
        assert entry['DetailType'] == 'workflow.node.failed'
        assert 'shared-default' not in json.dumps(client.invoke.call_args_list, default=str)


class TestSupervisorPath:
    def _patches(self, index, agent_org='Org Two'):
        import contextlib

        stack = contextlib.ExitStack()
        stack.enter_context(patch.object(index, 'load_config_from_dynamodb', return_value=_agent_row(agent_org)))
        stack.enter_context(patch.object(index, 'load_file_from_s3_into_tmp'))
        stack.enter_context(patch.object(index, 'post_task_complete'))
        stack.enter_context(patch.object(index, 'get_scoped_credentials', return_value=None))
        stack.enter_context(patch.object(index, 'TOOLS_CONFIG_TABLE', None))
        return stack

    def test_the_tenant_is_the_organisation_the_supervisor_stamped(self, index):
        run = MagicMock(name='run_agent_in_subprocess', return_value='done')
        with self._patches(index), patch.object(index, 'run_agent_in_subprocess', run):
            index.process_event(dict(SUPERVISOR_EVENT), {})
        assert run.call_args.kwargs['tenant_org_id'] == 'Org Two'

    def test_agent_input_and_agent_record_do_not_change_it(self, index):
        run = MagicMock(name='run_agent_in_subprocess', return_value='done')
        with self._patches(index), patch.object(index, 'run_agent_in_subprocess', run):
            index.process_event(dict(SUPERVISOR_EVENT), {})
        # the agent's name, description, config, record and input all say evil-org
        assert run.call_args.kwargs['tenant_org_id'] != 'evil-org'

    def test_a_dispatch_with_no_organisation_never_reaches_the_runner(self, index):
        event = {k: v for k, v in SUPERVISOR_EVENT.items() if k != 'orgId'}
        client = _client()
        with self._patches(index), patch.object(index, '_get_agent_runner_client', return_value=client):
            with pytest.raises(cg.CredentialRefusal):
                index.process_event(event, {})
        client.invoke.assert_not_called()


# ---------------------------------------------------------------------------
# Two organisations (CIT-877, review note N2 of PR #1103)
# ---------------------------------------------------------------------------

_ORG_A = 'Org One'
_ORG_B = 'Org Two'


def _shared_client():
    """One fake SDK client for several runs: every invoke gets a fresh answer."""
    client = MagicMock(name='lambda-client')
    client.invoke.side_effect = lambda **kw: {'Payload': io.BytesIO(json.dumps(_RESULT).encode()), 'StatusCode': 200}
    return client


def _drive(index, path, org, client, agent_org=None):
    """One run of organisation ``org`` through the worker's real
    ``run_agent_in_subprocess``, from the workflow-node or the supervisor
    caller. ``agent_org`` is the organisation the loaded agent record carries
    (the run's own organisation unless a test says otherwise)."""
    agent_org = org if agent_org is None else agent_org
    if path == 'node':
        _node_run(index, org, agent_org=agent_org, real_runner=True, client=client)
        return
    with TestSupervisorPath()._patches(index, agent_org), \
         patch.object(index, '_get_agent_runner_client', return_value=client):
        index.process_event(dict(SUPERVISOR_EVENT, orgId=org), {})


def _sent(call):
    """Everything one invoke call carries, as text."""
    return json.dumps(call.kwargs, default=lambda o: o.decode() if isinstance(o, bytes) else str(o))


@pytest.mark.parametrize('path', ['node', 'supervisor'])
class TestTwoOrganisations:
    def test_two_organisations_get_two_different_tenant_ids_on_the_invoke(self, index, path):
        client = _shared_client()
        _drive(index, path, _ORG_A, client)
        _drive(index, path, _ORG_B, client)
        first, second = [c.kwargs['TenantId'] for c in client.invoke.call_args_list]
        assert first == runner_tenant.encode_tenant_id(_ORG_A)
        assert second == runner_tenant.encode_tenant_id(_ORG_B)
        assert first != second

    def test_one_organisations_run_never_carries_the_others_tenant(self, index, path):
        client = _shared_client()
        _drive(index, path, _ORG_A, client)
        _drive(index, path, _ORG_B, client)
        for call, other in zip(client.invoke.call_args_list, (_ORG_B, _ORG_A)):
            sent = _sent(call)
            assert runner_tenant.encode_tenant_id(other) not in sent
            assert other not in sent

    def test_an_earlier_run_leaves_nothing_behind_for_the_next_one(self, index, path):
        client = _shared_client()
        for org in (_ORG_A, _ORG_B, _ORG_A):
            _drive(index, path, org, client)
        assert [c.kwargs['TenantId'] for c in client.invoke.call_args_list] == [
            runner_tenant.encode_tenant_id(org) for org in (_ORG_A, _ORG_B, _ORG_A)]

    def test_a_system_agent_runs_in_the_tenant_of_each_organisation_that_runs_it(self, index, path):
        # A seeded system agent carries the all-organisations sentinel and passes
        # the worker's same-organisation check (allow_system). Both organisations
        # run it; each run gets its own organisation's tenant and none gets the
        # sentinel's, which would put every organisation into one environment.
        from common.tenant_guard import ALL_ORGS

        client = _shared_client()
        _drive(index, path, _ORG_A, client, agent_org=ALL_ORGS)
        _drive(index, path, _ORG_B, client, agent_org=ALL_ORGS)
        ids = [c.kwargs['TenantId'] for c in client.invoke.call_args_list]
        assert ids == [runner_tenant.encode_tenant_id(_ORG_A), runner_tenant.encode_tenant_id(_ORG_B)]
        assert runner_tenant.encode_tenant_id(ALL_ORGS) not in ids


# ---------------------------------------------------------------------------
# No path reaches the runner function without the tenant (every caller)
# ---------------------------------------------------------------------------

def _python_sources():
    for path in _ARBITER.rglob('*.py'):
        parts = set(path.relative_to(_ARBITER).parts)
        if '__tests__' in parts or 'tests' in parts or path.name.startswith('test_') or path.name == 'conftest.py':
            continue
        yield path


def _calls(tree):
    for node in ast.walk(tree):
        if isinstance(node, ast.Call):
            fn = node.func
            name = fn.id if isinstance(fn, ast.Name) else fn.attr if isinstance(fn, ast.Attribute) else None
            yield name, node


class TestNoInvokePathLacksTheTenant:
    def test_every_call_of_run_agent_in_subprocess_passes_the_tenant(self):
        found = 0
        for path in _python_sources():
            tree = ast.parse(path.read_text(encoding='utf-8'))
            for name, call in _calls(tree):
                if name == 'run_agent_in_subprocess':
                    found += 1
                    assert any(k.arg == 'tenant_org_id' for k in call.keywords), f'{path}:{call.lineno}'
        assert found >= 2  # the workflow-node and the supervisor path

    def test_the_runner_is_invoked_in_one_place_and_that_call_carries_a_tenant_id(self):
        sites = []
        for path in _python_sources():
            tree = ast.parse(path.read_text(encoding='utf-8'))
            for fn in [n for n in ast.walk(tree) if isinstance(n, ast.FunctionDef)]:
                for name, call in _calls(fn):
                    if name == '_get_agent_runner_client':
                        sites.append((path.name, fn.name))
                    if name == 'invoke' and any(k.arg == 'FunctionName' for k in call.keywords):
                        fn_name = next(k.value for k in call.keywords if k.arg == 'FunctionName')
                        if isinstance(fn_name, ast.Name) and fn_name.id == 'name' and fn.name == '_invoke_agent_runner':
                            assert any(k.arg == 'TenantId' for k in call.keywords)
        # defined once, used in `_invoke_agent_runner` only
        assert sorted(set(s for s in sites if s[1] != '_get_agent_runner_client')) == [('index.py', '_invoke_agent_runner')]

    def test_no_other_python_module_reads_the_runner_function_name(self):
        for path in _python_sources():
            if path.name == 'index.py' and path.parent.name == 'workerWrapper':
                continue
            assert 'AGENT_RUNNER_FUNCTION' not in path.read_text(encoding='utf-8'), path

    def test_no_backend_lambda_or_script_invokes_the_runner(self):
        roots = [_REPO / 'backend' / 'src', _REPO / 'scripts', _REPO / 'frontend' / 'src']
        for root in roots:
            if not root.exists():
                continue
            for path in root.rglob('*'):
                if path.suffix not in {'.ts', '.tsx', '.js', '.mjs', '.py', '.sh'} or '__tests__' in path.parts \
                        or 'node_modules' in path.parts:
                    continue
                text = path.read_text(encoding='utf-8', errors='ignore')
                assert 'AGENT_RUNNER_FUNCTION' not in text, path
                if path.name == 'report-worker-egress.mjs':
                    continue  # a read-only report that takes the function's name as an argument
                assert 'citadel-agent-runner' not in text, path


# ---------------------------------------------------------------------------
# The SDK (item 3)
# ---------------------------------------------------------------------------

class TestSdkSendsTheTenantHeader:
    """The invoke goes out through the SDK the worker runs with. A hook answers
    the request, so nothing leaves the process."""

    def _real_client(self, index, monkeypatch):
        """The client ``_get_agent_runner_client`` builds, from the real SDK
        (the suite stubs ``boto3.client`` for every other test)."""
        import boto3

        monkeypatch.setenv('AWS_DEFAULT_REGION', 'us-west-2')
        monkeypatch.setenv('AWS_ACCESS_KEY_ID', 'AKIAEXAMPLE')
        monkeypatch.setenv('AWS_SECRET_ACCESS_KEY', 'example')
        monkeypatch.delenv('AWS_SESSION_TOKEN', raising=False)
        session = boto3.session.Session(region_name='us-west-2')
        monkeypatch.setattr(boto3, 'client', session.client)
        return index._get_agent_runner_client()

    def test_the_invoke_operation_of_this_sdk_has_the_tenant_member(self, index, monkeypatch):
        client = self._real_client(index, monkeypatch)
        members = client.meta.service_model.operation_model('Invoke').input_shape.members
        # If this fails, the layer's boto3 pin (arbiter/layers/common/requirements.txt)
        # is older than the tenant isolation feature: raise it, never drop the id.
        assert 'TenantId' in members
        meta = members['TenantId'].metadata
        assert meta['min'] == 1 and meta['max'] == 256
        assert members['TenantId'].serialization == {'location': 'header', 'name': 'X-Amz-Tenant-Id'}

    def test_the_worker_invoke_sends_the_x_amz_tenant_id_header(self, index, monkeypatch):
        from botocore.awsrequest import AWSResponse

        client = self._real_client(index, monkeypatch)
        seen = {}

        class _Raw(io.BytesIO):
            def stream(self, *a, **k):
                yield self.getvalue()

        def hook(request, **kwargs):
            seen['url'] = request.url
            seen['headers'] = {k.lower(): (v.decode() if isinstance(v, bytes) else v) for k, v in request.headers.items()}
            body = json.dumps(_RESULT).encode()
            resp = AWSResponse(request.url, 200, {'Content-Type': 'application/json'}, _Raw(body))
            return resp

        client.meta.events.register('before-send.lambda.Invoke', hook)
        with patch.object(index, '_get_agent_runner_client', return_value=client):
            _run(index, 'Acme Corp')
        assert seen['url'].endswith('/functions/citadel-agent-runner-tenant-test/invocations')
        assert seen['headers']['x-amz-tenant-id'] == runner_tenant.encode_tenant_id('Acme Corp')


# ---------------------------------------------------------------------------
# The runner logs the tenant the platform delivered
# ---------------------------------------------------------------------------

class TestRunnerLogsTheTenant:
    def test_the_bootstrap_context_carries_the_tenant_header(self):
        import agent_runner_bootstrap as bootstrap

        seen = {}

        def handler(event, context):
            seen['tenant'] = context.tenant_id
            return {'ok': True}

        headers = {'lambda-runtime-aws-request-id': 'r1', 'lambda-runtime-aws-tenant-id': 'org=20one',
                   'lambda-runtime-deadline-ms': '0'}
        with patch.object(bootstrap, '_fetch_event', return_value=(b'{}', headers)), \
             patch.object(bootstrap, '_post', return_value=True):
            assert bootstrap.serve_one_event({'AWS_LAMBDA_RUNTIME_API': 'x:1'}, handler) == 0
        assert seen['tenant'] == 'org=20one'

    def test_a_missing_header_is_none_not_an_invented_value(self):
        import agent_runner_bootstrap as bootstrap

        seen = {}
        with patch.object(bootstrap, '_fetch_event', return_value=(b'{}', {'lambda-runtime-aws-request-id': 'r1'})), \
             patch.object(bootstrap, '_post', return_value=True):
            bootstrap.serve_one_event({'AWS_LAMBDA_RUNTIME_API': 'x:1'},
                                      lambda e, c: seen.setdefault('tenant', c.tenant_id) and {})
        assert seen['tenant'] is None

    def test_handle_event_logs_one_agent_run_tenant_line_without_any_event_content(self, capsys):
        import agent_runner_host as host

        event = {'scopedCredentials': {'secretAccessKey': 'SECRET-VALUE'}, 'request': {'prompt': 'P'}}
        with patch.object(host, '_parse_event', return_value=SimpleNamespace()), \
             patch.object(host, '_worker', return_value=MagicMock()), \
             patch.object(host, '_run', return_value={'version': 1}):
            host.handle_event(event, SimpleNamespace(tenant_id='org=20one'))
        lines = [json.loads(line) for line in capsys.readouterr().out.splitlines() if line.startswith('{')]
        tenant_lines = [line for line in lines if line.get('action') == 'agent_run_tenant']
        assert len(tenant_lines) == 1
        assert tenant_lines[0]['tenantId'] == 'org=20one'
        assert 'SECRET-VALUE' not in json.dumps(tenant_lines[0])
