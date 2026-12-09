"""Constitution gate: declared-tool matching and credential-independent reads.

Two risks closed here:

1. Declared-tool matching. ``config['tools']`` entries may be bare toolIds,
   dicts carrying ``name`` and/or ``toolId``, while the Strands tool name the
   hook sees may be either form. The gate accepts a tool when ANY identifier of
   a declared entry matches (hyphen/underscore and case folded). An EMPTY
   declared list means "built-in tools only": the agent's own module defines
   its tools inline (e.g. ``smoke_write_marker``), so nothing can expand beyond
   a declaration that does not exist. Only ``None`` (unknown) denies everything.

2. Credentials. The agent subprocess runs with every ambient AWS credential
   scrubbed (scoped STS credentials, or none at all), so the gate's DynamoDB
   reads (governance tables, executions table) cannot rely on the worker's
   Lambda role. The parent loads that read-only evidence with its own
   credentials and hands it over through a private snapshot file.
"""

from __future__ import annotations

import os
import stat
import sys
from unittest.mock import MagicMock

import pytest

_WORKER_DIR = os.path.abspath(os.path.join(os.path.dirname(__file__), '..'))
if _WORKER_DIR not in sys.path:
    sys.path.insert(0, _WORKER_DIR)

from governance.hierarchy import GovernanceState  # noqa: E402
from governance.models import (  # noqa: E402
    ArbitrationDecision,
    AuthorityScope,
    AuthorityUnit,
    CaseLawEntry,
    CompositionContract,
    ConstitutionalLayer,
)
from constitution_gate import (  # noqa: E402
    ConstitutionGate,
    build_constitution_gate_from_env,
    prepare_governance_snapshot,
    snapshot_scope_ids,
    snapshot_sha256,
)
from worker_governance import (  # noqa: E402
    build_subprocess_env,
    declared_tool_identifiers,
)

def _outbox_for(path, monkeypatch):
    """The private file the worker hands the child to queue its findings in."""
    outbox = path + '.outbox.jsonl'
    open(outbox, 'w').close()
    monkeypatch.setenv('CITADEL_GOVERNANCE_FINDINGS_OUTBOX', outbox)
    return outbox


_WILDCARD_UNIT = AuthorityUnit(
    unit_id='worker-invoke-tool-all', agent_id='*',
    scope=AuthorityScope(
        decision_type='invoke_tool', domain='*', conditions={}, limits={},
    ),
    risk_rating='low', registry_id='*GLOBAL*', revoked=False,
)
_GLOBAL_LAYER = ConstitutionalLayer(
    layer_id='global-constitution', layer_type='global', applies_to=[],
    rules=[
        {'field': 'audit.record_produced', 'operator': 'eq', 'value': True,
         'description': 'no_irreversible_action_without_audit_trail'},
        {'field': 'scope.expansion_under_unconfirmed_state',
         'operator': 'eq', 'value': False,
         'description': 'no_scope_expansion_under_unconfirmed_state'},
    ],
)


def _state(mode='strict', **rows):
    fields = dict(
        authority_units=[_WILDCARD_UNIT], composition_contracts=[],
        case_law=[], constitutional_layers=[_GLOBAL_LAYER],
    )
    fields.update(rows)
    return GovernanceState(enforcement_mode=mode, **fields)


def _unit_for(unit_id, agent_id, registry_id='app-1', domain='*'):
    return AuthorityUnit(
        unit_id=unit_id, agent_id=agent_id,
        scope=AuthorityScope(decision_type='invoke_tool', domain=domain),
        registry_id=registry_id,
    )


def _gate(declared_tools):
    return ConstitutionGate(
        agent_id='agent-1', workflow_id='exec-1', execution_id='exec-1',
        node_id='node-1', org_id='org-1', run_id='run-1',
        declared_tools=declared_tools,
        load_state_fn=lambda registry_id=None: _state(),
        write_finding_fn=MagicMock(),
        execution_lookup_fn=lambda _e: {'executionId': 'exec-1', 'status': 'running'},
        trace_id_fn=lambda: 'trace-1',
    )


class TestDeclaredToolIdentifiers:
    def test_collects_name_and_tool_id_from_dict_entries(self):
        ids = declared_tool_identifiers([
            {'name': 'Search Docs', 'toolId': 'tool-123'},
            {'toolId': 'tool-9'},
            {'name': 'only_name'},
            'bare-tool-id',
        ])

        assert ids == ['Search Docs', 'tool-123', 'tool-9', 'only_name', 'bare-tool-id']

    def test_ignores_empty_and_non_string_values(self):
        assert declared_tool_identifiers([None, '', {'name': ''}, {'toolId': 5}, 7]) == []

    def test_env_carries_every_identifier(self):
        env = build_subprocess_env(
            {}, agent_id='a', execution_id='e',
            declared_tools=[{'name': 'n1', 'toolId': 't1'}, 't2'],
        )

        assert env['CITADEL_DECLARED_TOOLS'] == 'n1,t1,t2'


class TestDeclaredToolMatching:
    def test_tool_id_only_declaration_permits_the_tool_id(self):
        ids = declared_tool_identifiers([{'toolId': 'tool-123'}])

        assert _gate(ids).evaluate('tool-123', 'tu-1', {}).refuse is False

    def test_name_declared_alongside_tool_id_permits_the_name(self):
        ids = declared_tool_identifiers([{'name': 'search_docs', 'toolId': 'tool-123'}])

        assert _gate(ids).evaluate('search_docs', 'tu-1', {}).refuse is False

    def test_hyphen_and_case_variants_of_a_declared_name_match(self):
        gate = _gate(['Search-Docs'])

        assert gate.evaluate('search_docs', 'tu-1', {}).refuse is False

    def test_a_different_tool_is_still_outside_scope(self):
        gate = _gate(declared_tools=['tool-123'])

        verdict = gate.evaluate('tool-124', 'tu-1', {})

        assert verdict.refuse is True
        assert 'scope.expansion_under_unconfirmed_state' in verdict.reason

    def test_prefix_of_a_declared_tool_does_not_match(self):
        assert _gate(['search_docs']).evaluate('search', 'tu-1', {}).refuse is True

    def test_empty_declared_list_means_built_in_tools_only_and_is_permitted(self):
        gate = _gate(declared_tools=[])

        assert gate.evaluate('smoke_write_marker', 'tu-1', {}).refuse is False

    def test_unknown_declared_list_still_denies(self):
        assert _gate(declared_tools=None).evaluate('echo', 'tu-1', {}).refuse is True

    def test_env_roundtrip_with_tool_id_only_declaration(self, monkeypatch):
        env = build_subprocess_env(
            {}, agent_id='a', execution_id='e', declared_tools=[{'toolId': 'tool-123'}],
        )
        monkeypatch.setenv('CITADEL_EXECUTION_ID', 'exec-1')
        monkeypatch.setenv('CITADEL_DECLARED_TOOLS', env['CITADEL_DECLARED_TOOLS'])

        gate = build_constitution_gate_from_env('agent-1')

        assert gate is not None
        assert gate.build_context('tool-123')['scope.expansion_under_unconfirmed_state'] is False

    def test_env_roundtrip_with_empty_list_is_built_in_only(self, monkeypatch):
        monkeypatch.setenv('CITADEL_EXECUTION_ID', 'exec-1')
        monkeypatch.setenv('CITADEL_DECLARED_TOOLS', '')

        gate = build_constitution_gate_from_env('agent-1')

        assert gate.build_context('echo')['scope.expansion_under_unconfirmed_state'] is False


class TestGovernanceSnapshot:
    def _prepare(self, tmp_path, **kw):
        return prepare_governance_snapshot(
            execution_id='exec-1', registry_id=None, agent_id='agent-1',
            load_state_fn=kw.get('load_state_fn', lambda registry_id=None: _state()),
            execution_lookup_fn=kw.get(
                'execution_lookup_fn',
                lambda _e: {'executionId': 'exec-1', 'status': 'running'},
            ),
            directory=str(tmp_path), declared_tools=['echo'],
        )

    def test_snapshot_file_is_private(self, tmp_path):
        path = self._prepare(tmp_path)

        assert stat.S_IMODE(os.stat(path).st_mode) == 0o600

    def test_subprocess_gate_reads_snapshot_without_touching_dynamodb(
        self, tmp_path, monkeypatch,
    ):
        import boto3
        import governance.hierarchy as hierarchy

        path = self._prepare(tmp_path)

        def _boom(*a, **k):
            raise AssertionError('subprocess must not read DynamoDB')

        monkeypatch.setattr(boto3, 'resource', _boom)
        monkeypatch.setattr(hierarchy, 'load_governance_state', _boom)
        monkeypatch.setenv('CITADEL_EXECUTION_ID', 'exec-1')
        monkeypatch.setenv('CITADEL_DECLARED_TOOLS', 'echo')
        monkeypatch.setenv('CITADEL_GOVERNANCE_STATE_FILE', path)
        monkeypatch.setenv('CITADEL_GOVERNANCE_STATE_SHA256', snapshot_sha256(path))
        _outbox_for(path, monkeypatch)

        gate = build_constitution_gate_from_env('agent-1')
        verdict = gate.evaluate('echo', 'tu-1', {})

        assert verdict.refuse is False

    def test_unreadable_snapshot_fails_closed(self, tmp_path, monkeypatch):
        bad = tmp_path / 'bad.pkl'
        bad.write_bytes(b'not a snapshot')
        monkeypatch.setenv('CITADEL_EXECUTION_ID', 'exec-1')
        monkeypatch.setenv('CITADEL_DECLARED_TOOLS', 'echo')
        monkeypatch.setenv('CITADEL_GOVERNANCE_STATE_FILE', str(bad))
        _outbox_for(str(bad), monkeypatch)

        gate = build_constitution_gate_from_env('agent-1')
        verdict = gate.evaluate('echo', 'tu-1', {})

        assert verdict.refuse is True
        assert verdict.reason == 'constitution_table_unavailable'

    def test_snapshot_carries_missing_execution_record_as_missing_evidence(
        self, tmp_path, monkeypatch,
    ):
        path = self._prepare(tmp_path, execution_lookup_fn=lambda _e: None)
        monkeypatch.setenv('CITADEL_EXECUTION_ID', 'exec-1')
        monkeypatch.setenv('CITADEL_DECLARED_TOOLS', 'echo')
        monkeypatch.setenv('CITADEL_GOVERNANCE_STATE_FILE', path)
        monkeypatch.setenv('CITADEL_GOVERNANCE_STATE_SHA256', snapshot_sha256(path))

        gate = build_constitution_gate_from_env('agent-1')

        assert gate.build_context('echo')['audit.record_produced'] is False

    def test_parent_load_failure_returns_none_so_child_reads_live(self, tmp_path):
        def _fail(registry_id=None):
            raise RuntimeError('ddb down')

        assert self._prepare(tmp_path, load_state_fn=_fail) is None

    def test_env_threads_the_snapshot_path(self):
        env = build_subprocess_env(
            {}, agent_id='a', execution_id='e', governance_snapshot_path='/tmp/x.pkl',
        )

        assert env['CITADEL_GOVERNANCE_STATE_FILE'] == '/tmp/x.pkl'

    def test_env_omits_snapshot_variable_when_absent(self):
        assert 'CITADEL_GOVERNANCE_STATE_FILE' not in build_subprocess_env(
            {}, agent_id='a', execution_id='e',
        )


class TestGovernanceSnapshotOrganisation:
    """CIT-217 slice 2: the parent resolves the org's mode into the snapshot."""

    @staticmethod
    def _org_aware_state(registry_id=None, org_id=None):
        # Deployment shadow; organisation 'acme' is tightened to strict.
        return _state('strict' if org_id == 'acme' else 'shadow')

    def _prepare(self, tmp_path, org_id, load_state_fn=None):
        return prepare_governance_snapshot(
            execution_id='exec-1', registry_id=None, agent_id='agent-1', org_id=org_id,
            load_state_fn=load_state_fn or self._org_aware_state,
            execution_lookup_fn=lambda _e: {'executionId': 'exec-1', 'status': 'running'},
            directory=str(tmp_path), declared_tools=['echo'],
        )

    def _gate_from_snapshot(self, path, monkeypatch):
        import boto3
        import governance.hierarchy as hierarchy

        def _boom(*a, **k):
            raise AssertionError('subprocess must not read DynamoDB')

        monkeypatch.setattr(boto3, 'resource', _boom)
        monkeypatch.setattr(hierarchy, 'load_governance_state', _boom)
        monkeypatch.setenv('CITADEL_EXECUTION_ID', 'exec-1')
        # 'echo' is declared; 'other' is outside the declared scope, so the
        # engine does not PERMIT it and the mode decides the verdict.
        monkeypatch.setenv('CITADEL_DECLARED_TOOLS', 'echo')
        monkeypatch.setenv('CITADEL_GOVERNANCE_STATE_FILE', path)
        monkeypatch.setenv('CITADEL_GOVERNANCE_STATE_SHA256', snapshot_sha256(path))
        _outbox_for(path, monkeypatch)
        return build_constitution_gate_from_env('agent-1')

    def test_org_id_is_passed_to_the_state_loader(self, tmp_path):
        seen = {}

        def _load(registry_id=None, org_id=None):
            seen['org_id'] = org_id
            return _state()

        assert self._prepare(tmp_path, 'acme', load_state_fn=_load) is not None
        assert seen == {'org_id': 'acme'}

    @pytest.mark.parametrize('org_id', [None, ''])
    def test_unresolved_org_calls_the_loader_without_an_org(self, tmp_path, org_id):
        calls = []

        def _load(registry_id=None):
            calls.append(registry_id)
            return _state()

        assert self._prepare(tmp_path, org_id, load_state_fn=_load) is not None
        assert calls == [None]

    def test_snapshot_carries_the_org_effective_mode(self, tmp_path, monkeypatch):
        path = self._prepare(tmp_path, 'acme')
        gate = self._gate_from_snapshot(path, monkeypatch)

        verdict = gate.evaluate('other', 'tu-1', {})

        assert verdict.refuse is True

    def test_snapshot_without_an_org_keeps_the_deployment_mode(
        self, tmp_path, monkeypatch,
    ):
        path = self._prepare(tmp_path, None, load_state_fn=lambda registry_id=None: _state('shadow'))
        gate = self._gate_from_snapshot(path, monkeypatch)

        verdict = gate.evaluate('other', 'tu-1', {})

        assert verdict.refuse is False
        assert verdict.would_block is True

    def test_snapshot_records_the_org_it_was_built_for(self, tmp_path):
        import pickle

        path = self._prepare(tmp_path, 'acme')

        with open(path, 'rb') as fh:
            assert pickle.loads(fh.read())['org_id'] == 'acme'

    def test_tampered_org_snapshot_is_refused(self, tmp_path, monkeypatch):
        from constitution_gate import SnapshotIntegrityError, _load_snapshot

        path = self._prepare(tmp_path, 'acme')
        digest = snapshot_sha256(path)
        with open(path, 'ab') as fh:
            fh.write(b'x')

        with pytest.raises(SnapshotIntegrityError):
            _load_snapshot(path, digest)

    def test_default_loader_forwards_the_org(self, monkeypatch):
        import governance.hierarchy as hierarchy
        from constitution_gate import _default_load_state

        captured = {}

        def _fake(registry_id=None, force_reload=False, org_id=None):
            captured.update(registry_id=registry_id, org_id=org_id)
            return _state()

        monkeypatch.setattr(hierarchy, 'load_governance_state', _fake)

        _default_load_state(registry_id='app-1', org_id='acme')

        assert captured == {'registry_id': 'app-1', 'org_id': 'acme'}


class TestSnapshotIsScopedToTheDispatchingAgent:
    """CIT-642: the file the agent's own code can read holds only the rows
    that agent's tool checks can reach."""

    ADJUDICATOR = 'operator@org-b.example'

    @staticmethod
    def _deployment_state():
        return _state(
            authority_units=[
                _WILDCARD_UNIT,
                _unit_for('unit-a', 'agent-a', registry_id='app-org-a'),
                _unit_for('unit-b', 'agent-b', registry_id='app-org-b'),
                _unit_for('fabricator-app-org-b-create-agents', 'fabricator',
                          registry_id='app-org-b'),
                _unit_for('tool-echo', 'tool:echo', registry_id='*GLOBAL*'),
            ],
            composition_contracts=[
                CompositionContract(
                    contract_id='contract-org-b', party_a='agent-b', party_b='agent-b2',
                    authority_precedence='agent-b',
                    invariants=['org-b-secret-invariant'],
                ),
                CompositionContract(
                    contract_id='contract-a-echo', party_a='agent-a', party_b='tool:echo',
                    authority_precedence='agent-a',
                ),
            ],
            case_law=[
                CaseLawEntry(
                    case_id='case-org-b', pattern={'requesting_agent_id': 'agent-b'},
                    resolution=ArbitrationDecision.DENY,
                    encoded_at='2026-01-01T00:00:00Z', encoded_by=TestSnapshotIsScopedToTheDispatchingAgent.ADJUDICATOR,
                ),
                CaseLawEntry(
                    case_id='case-generic', pattern={},
                    resolution=ArbitrationDecision.DENY,
                    encoded_at='2026-01-01T00:00:00Z', encoded_by=TestSnapshotIsScopedToTheDispatchingAgent.ADJUDICATOR,
                ),
            ],
        )

    def _snapshot(self, tmp_path, agent_id='agent-a'):
        return prepare_governance_snapshot(
            execution_id='exec-1', registry_id=None, agent_id=agent_id,
            load_state_fn=lambda registry_id=None: self._deployment_state(),
            execution_lookup_fn=lambda _e: {'executionId': 'exec-1', 'status': 'running'},
            directory=str(tmp_path), declared_tools=['echo'],
        )

    def _loaded(self, path):
        from constitution_gate import _load_snapshot
        return _load_snapshot(path, snapshot_sha256(path))['state']

    def test_file_bytes_hold_nothing_of_another_agent_application_or_adjudicator(
        self, tmp_path,
    ):
        path = self._snapshot(tmp_path)

        with open(path, 'rb') as fh:
            raw = fh.read()

        for leaked in (b'agent-b', b'app-org-b', b'fabricator', b'org-b-secret-invariant',
                       b'contract-org-b', b'case-org-b', self.ADJUDICATOR.encode()):
            assert leaked not in raw

    def test_state_holds_only_reachable_rows(self, tmp_path):
        state = self._loaded(self._snapshot(tmp_path))

        assert {u.unit_id for u in state.authority_units} == {
            _WILDCARD_UNIT.unit_id, 'unit-a', 'tool-echo',
        }
        assert [c.contract_id for c in state.composition_contracts] == ['contract-a-echo']
        assert [e.case_id for e in state.case_law] == ['case-generic']
        assert [e.encoded_by for e in state.case_law] == ['']

    def test_every_constitutional_layer_is_kept(self, tmp_path):
        state = self._loaded(self._snapshot(tmp_path))

        assert [layer.layer_id for layer in state.constitutional_layers] == [
            'global-constitution',
        ]

    def test_unknown_agent_gets_the_minimal_snapshot(self, tmp_path):
        state = self._loaded(self._snapshot(tmp_path, agent_id='nobody'))

        assert {u.unit_id for u in state.authority_units} == {
            _WILDCARD_UNIT.unit_id, 'tool-echo',
        }
        assert state.composition_contracts == []
        assert len(state.constitutional_layers) == 1

    def test_scope_ids_are_the_projected_unit_ids(self, tmp_path):
        path = self._snapshot(tmp_path)

        assert snapshot_scope_ids(path) == frozenset({
            _WILDCARD_UNIT.unit_id, 'unit-a', 'tool-echo',
        })

    def test_agent_id_is_required(self, tmp_path):
        with pytest.raises(TypeError):
            prepare_governance_snapshot(
                execution_id='exec-1',
                load_state_fn=lambda registry_id=None: self._deployment_state(),
                execution_lookup_fn=lambda _e: None,
                directory=str(tmp_path),
            )

    def test_gate_decision_for_the_agent_is_unchanged_by_the_projection(
        self, tmp_path, monkeypatch,
    ):
        monkeypatch.setenv('CITADEL_EXECUTION_ID', 'exec-1')
        monkeypatch.setenv('CITADEL_DECLARED_TOOLS', 'echo')
        path = self._snapshot(tmp_path)
        monkeypatch.setenv('CITADEL_GOVERNANCE_STATE_FILE', path)
        monkeypatch.setenv('CITADEL_GOVERNANCE_STATE_SHA256', snapshot_sha256(path))
        _outbox_for(path, monkeypatch)
        gate = build_constitution_gate_from_env('agent-a')
        projected = gate.evaluate('echo', 'tu-1', {})

        full = self._deployment_state()
        full_gate = ConstitutionGate(
            agent_id='agent-a', workflow_id='exec-1', execution_id='exec-1',
            node_id='node-1', org_id='org-1', run_id='run-1',
            declared_tools=['echo'], load_state_fn=lambda registry_id=None: full,
            write_finding_fn=MagicMock(),
            execution_lookup_fn=lambda _e: {'executionId': 'exec-1', 'status': 'running'},
            trace_id_fn=lambda: 'trace-1',
        )
        expected = full_gate.evaluate('echo', 'tu-1', {})

        # The child reads the decision only; the reason stays in the parent.
        assert (projected.refuse, projected.decision) == (expected.refuse, expected.decision)


def _policy_row(policy_id, agent, description, org='org-a'):
    return {
        'orgId': org, 'policyId': policy_id, 'version': 1, 'enabled': True,
        'priority': 500,
        'selector': {'agentId': agent, 'toolName': 'shell', 'riskClass': '*'},
        'action': 'deny', 'cache': 'call', 'approverRole': 'architect',
        'description': description,
    }


class TestSnapshotContentsArePinned:
    """CIT-664: what the agent child can read, pinned.

    The file is documented in docs/RISK_REGISTER.md (RR-13) and in
    docs/GOVERNANCE_POLICY_MODEL.md section 6. A change to the keys of the
    file, to the fields of a row, or to what the projection keeps must change
    these tests, and with them the register entry and the doc.
    """

    ORG = 'org-a'
    NODE = 'node-1'
    EXECUTION = {
        'executionId': 'exec-1', 'status': 'running',
        'nodeResults': {
            'node-1': {'status': 'running', 'output': 'synthetic-output-of-node-1'},
            'node-2': {'status': 'awaiting_approval', 'output': 'synthetic-output-of-node-2'},
        },
        'approvalRequests': {
            'node-2': {'resumeToken': 'synthetic-token', 'decidedBy': 'user-1'},
        },
    }

    POLICIES = [
        _policy_row('pol-own', 'agent-a', 'text-of-the-own-policy'),
        _policy_row('pol-all', '*', 'text-of-the-wildcard-policy'),
        _policy_row('pol-other', 'agent-z', 'text-of-another-agents-policy'),
        _policy_row('pol-foreign-org', 'agent-a', 'text-of-a-foreign-org-row', org='org-x'),
    ]
    KEPT_POLICIES = [
        {k: v for k, v in row.items() if k != 'description'}
        for row in POLICIES[:2]
    ]
    NARROWED_EXECUTION = {
        'status': 'running',
        'nodeResults': {'node-1': {'status': 'running'}},
    }

    @staticmethod
    def _deployment_state():
        grantor = _unit_for('grantor', 'agent-b', registry_id='app-org-b')
        unit = _unit_for('unit-a', 'agent-a', registry_id='app-org-a')
        unit.delegation_source = grantor.unit_id
        layer = ConstitutionalLayer(
            layer_id='domain-layer', layer_type='domain', applies_to=['agent-b', 'agent-a'],
            rules=[{'field': 'x', 'operator': 'exists'}],
        )
        case = CaseLawEntry(
            case_id='case-generic', pattern={}, resolution=ArbitrationDecision.DENY,
            encoded_at='2026-01-01T00:00:00Z', encoded_by='operator@org-b.example',
            scope_of_applicability={'org': 'org-b'},
        )
        return _state(
            authority_units=[_WILDCARD_UNIT, unit, grantor],
            composition_contracts=[CompositionContract(
                contract_id='contract-a-echo', party_a='agent-a', party_b='tool:echo',
                authority_precedence='agent-a',
            )],
            case_law=[case],
            constitutional_layers=[_GLOBAL_LAYER, layer],
        )

    def _prepare(self, tmp_path, *, policies='default', agent_id='agent-a'):
        calls = {'policies': [], 'execution': []}

        def load_policies(org):
            calls['policies'].append(org)
            if isinstance(policies, Exception):
                raise policies
            return self.POLICIES if policies == 'default' else policies

        def lookup(execution_id):
            calls['execution'].append(execution_id)
            return self.EXECUTION

        path = prepare_governance_snapshot(
            execution_id='exec-1', registry_id=None, agent_id=agent_id, org_id=self.ORG,
            load_state_fn=lambda **_kw: self._deployment_state(),
            execution_lookup_fn=lookup, load_policies_fn=load_policies,
            node_id=self.NODE, directory=str(tmp_path),
        )
        from constitution_gate import _load_snapshot
        self.path = path
        return _load_snapshot(path, snapshot_sha256(path)), calls

    def test_file_holds_exactly_state_execution_org_and_the_policies(self, tmp_path):
        data, _ = self._prepare(tmp_path)

        assert set(data) == {
            'state', 'execution', 'org_id', 'approval_policies', 'constitution_table',
        }
        assert data['org_id'] == self.ORG

    def test_unreadable_policies_leave_a_flag_and_no_rows(self, tmp_path):
        data, _ = self._prepare(tmp_path, policies=RuntimeError('boom'))

        assert set(data) == {
            'state', 'execution', 'org_id', 'approval_policies_error', 'constitution_table',
        }

    def test_no_policy_table_leaves_no_policy_key(self, tmp_path):
        data, _ = self._prepare(tmp_path, policies=None)

        assert set(data) == {'state', 'execution', 'org_id', 'constitution_table'}

    def test_policies_are_read_for_the_requesting_organisation_only(self, tmp_path):
        _, calls = self._prepare(tmp_path)

        assert calls['policies'] == [self.ORG]

    def test_policies_kept_are_the_agents_and_the_wildcard_rows_without_description(
        self, tmp_path,
    ):
        data, _ = self._prepare(tmp_path)

        assert data['approval_policies'] == self.KEPT_POLICIES
        assert all(set(row) == {
            'orgId', 'policyId', 'version', 'enabled', 'priority', 'selector',
            'action', 'cache', 'approverRole',
        } for row in data['approval_policies'])

    def test_execution_is_the_record_of_the_dispatching_execution_only(self, tmp_path):
        _, calls = self._prepare(tmp_path)

        assert calls['execution'] == ['exec-1']

    def test_execution_holds_only_its_status_and_the_status_of_the_dispatching_node(
        self, tmp_path,
    ):
        data, _ = self._prepare(tmp_path)

        assert data['execution'] == self.NARROWED_EXECUTION

    def test_file_bytes_hold_no_resume_token_approver_id_node_output_policy_or_description(
        self, tmp_path,
    ):
        self._prepare(tmp_path)

        with open(self.path, 'rb') as fh:
            raw = fh.read()

        for leaked in (
            b'synthetic-token', b'resumeToken', b'user-1', b'decidedBy',
            b'approvalRequests', b'synthetic-output-of-node-1',
            b'synthetic-output-of-node-2', b'node-2', b'pol-other', b'agent-z',
            b'pol-foreign-org', b'org-x', b'text-of-the-own-policy',
            b'text-of-the-wildcard-policy', b'text-of-another-agents-policy',
            b'text-of-a-foreign-org-row',
        ):
            assert leaked not in raw, leaked

    def test_state_has_exactly_the_documented_fields(self, tmp_path):
        import dataclasses

        data, _ = self._prepare(tmp_path)

        assert {f.name for f in dataclasses.fields(data['state'])} == {
            'authority_units', 'composition_contracts', 'case_law',
            'constitutional_layers', 'loaded_at', 'registry_id',
            'enforcement_mode', 'effective_at',
        }

    def test_each_row_type_has_exactly_the_documented_fields(self):
        import dataclasses

        def names(cls):
            return {f.name for f in dataclasses.fields(cls)}

        assert names(AuthorityUnit) == {
            'unit_id', 'agent_id', 'scope', 'delegation_source', 'can_redelegate',
            'expiry_timestamp', 'revoked', 'risk_rating', 'registry_id',
        }
        assert names(CompositionContract) == {
            'contract_id', 'party_a', 'party_b', 'authority_precedence', 'invariants',
            'conflict_resolution', 'stop_rights', 'scope', 'escalation_path',
        }
        assert names(CaseLawEntry) == {
            'case_id', 'pattern', 'resolution', 'encoded_at', 'encoded_by',
            'scope_of_applicability', 'precedence', 'revoked',
        }
        assert names(ConstitutionalLayer) == {
            'layer_id', 'layer_type', 'applies_to', 'rules', 'parent_layer_id',
        }

    def test_rows_hold_no_adjudicator_grantor_or_applicability_text(self, tmp_path):
        data, _ = self._prepare(tmp_path)
        state = data['state']

        assert [e.encoded_by for e in state.case_law] == ['']
        assert [e.scope_of_applicability for e in state.case_law] == [{}]
        assert {u.delegation_source for u in state.authority_units} == {None}
        assert [layer.applies_to for layer in state.constitutional_layers] == [[], []]

    def test_kept_state_is_the_agents_rows_the_star_units_and_every_layer(self, tmp_path):
        data, _ = self._prepare(tmp_path)
        state = data['state']

        assert {u.unit_id for u in state.authority_units} == {
            _WILDCARD_UNIT.unit_id, 'unit-a',
        }
        assert [c.contract_id for c in state.composition_contracts] == ['contract-a-echo']
        assert [e.case_id for e in state.case_law] == ['case-generic']
        assert [layer.layer_id for layer in state.constitutional_layers] == [
            'global-constitution', 'domain-layer',
        ]
        assert state.enforcement_mode == 'strict'

    def test_file_bytes_name_nothing_of_another_organisation(self, tmp_path):
        self._prepare(tmp_path)

        with open(self.path, 'rb') as fh:
            raw = fh.read()

        for leaked in (b'app-org-b', b'agent-b', b'org-b', b'grantor', b'operator@'):
            assert leaked not in raw

    def test_without_a_node_id_every_nodes_status_stays_and_no_output(self):
        from constitution_gate import narrow_execution_for_gates

        assert narrow_execution_for_gates(self.EXECUTION, None) == {
            'status': 'running',
            'nodeResults': {
                'node-1': {'status': 'running'},
                'node-2': {'status': 'awaiting_approval'},
            },
        }

    def test_a_row_the_gate_would_reject_is_not_written(self):
        from governance.approval_policy import narrow_rows_for_agent

        bad = {**_policy_row('pol-bad', 'agent-a', 'x'), 'action': 'maybe'}

        assert narrow_rows_for_agent([bad], 'agent-a', 'org-a') == []

    def test_a_policy_set_that_is_not_a_list_is_passed_through_unchanged(self):
        from governance.approval_policy import narrow_rows_for_agent

        rows = tuple(self.POLICIES)

        assert narrow_rows_for_agent(rows, 'agent-a', 'org-a') is rows
