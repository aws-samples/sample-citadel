"""Outbox identity stamping.

The agent subprocess can write the findings outbox, so the parent builds each
ledger row from its own context. Tenant and identity fields in the file are
never copied; a line that disagrees is dropped and counted
(``GovernanceOutboxRejected``), and scopes outside the known set are refused.
"""
from __future__ import annotations

import json
import os
import sys
import time
from unittest.mock import MagicMock

import pytest

_WORKER_DIR = os.path.abspath(os.path.join(os.path.dirname(__file__), '..'))
if _WORKER_DIR not in sys.path:
    sys.path.insert(0, _WORKER_DIR)
_TESTS_DIR = os.path.dirname(os.path.abspath(__file__))
if _TESTS_DIR not in sys.path:
    sys.path.insert(0, _TESTS_DIR)

from governance.models import ArbitrationDecision, GovernanceFinding  # noqa: E402

import constitution_gate  # noqa: E402
from constitution_gate import (  # noqa: E402
    OutboxIdentity,
    drain_findings_outbox,
    prepare_governance_snapshot,
)
from test_constitution_gate_scope_and_snapshot import _state  # noqa: E402


def _snapshot(tmp_path):
    return prepare_governance_snapshot(
        execution_id='exec-1', registry_id=None, agent_id='agent-A',
        load_state_fn=lambda registry_id=None: _state(),
        execution_lookup_fn=lambda _e: {'executionId': 'exec-1', 'status': 'running'},
        directory=str(tmp_path),
    )


_IDENTITY = OutboxIdentity(
    workflow_id='exec-1', org_id='org-1', agent_id='agent-A',
    run_id='run-1', trace_id='trace-parent', node_id='n0',
)


def _line(finding) -> str:
    from governance.ledger import _serialize_finding
    return json.dumps(_serialize_finding(finding)) + '\n'


def _child_finding(**kw):
    fields = dict(
        workflow_id='exec-1', decision=ArbitrationDecision.PERMIT,
        requesting_agent='agent-A', target_agent='tool:echo', reason='tool_permitted',
        scope_evaluated='worker-tool-dispatch',
    )
    fields.update(kw)
    return GovernanceFinding.create(**fields)


def _drain(tmp_path, findings, identity=_IDENTITY, lines=None):
    path = tmp_path / 'outbox.jsonl'
    path.write_text(''.join(lines if lines is not None else (_line(f) for f in findings)))
    write = MagicMock()
    result = drain_findings_outbox(str(path), identity=identity, write_finding_fn=write)
    return result, [c.args[0] for c in write.call_args_list]


class TestOutboxIdentityStamping:
    def test_forged_org_id_is_dropped_and_counted(self, tmp_path, capsys):
        result, written = _drain(tmp_path, [_child_finding(org_id='org-victim')])

        assert written == []
        assert result.rejected == 1
        assert result.failed == 1
        assert result.permit_failures == ['<rejected>']
        emf = [json.loads(line) for line in capsys.readouterr().out.splitlines()
               if '"_aws"' in line][0]
        assert emf['GovernanceOutboxRejected'] == 1

    def test_legitimate_line_is_written_with_the_parents_identity_fields(self, tmp_path):
        child = _child_finding(
            org_id='org-1', trace_id='trace-forged', run_id=None,
            escalation_target='attacker', residual_authority_denial=True,
            contract_evaluated='contract-1',
        )

        result, written = _drain(tmp_path, [child])

        assert result.written == 1
        assert result.rejected == 0
        row = written[0]
        assert row.workflow_id == 'exec-1'
        assert row.org_id == 'org-1'
        assert row.requesting_agent == 'agent-A'
        assert row.run_id == 'run-1'
        assert row.trace_id == 'trace-parent'
        assert row.escalation_target is None
        assert row.residual_authority_denial is False
        assert row.decision == ArbitrationDecision.PERMIT
        assert row.target_agent == 'tool:echo'
        assert row.reason == 'tool_permitted'
        assert row.scope_evaluated == 'worker-tool-dispatch'
        assert row.contract_evaluated == 'contract-1'
        assert row.finding_id == child.finding_id

    def test_line_without_tenant_fields_is_stamped_from_the_parent(self, tmp_path):
        result, written = _drain(tmp_path, [_child_finding()])

        assert result.written == 1
        assert written[0].org_id == 'org-1'
        assert written[0].run_id == 'run-1'

    @pytest.mark.parametrize('override', [
        {'workflow_id': 'someone-else'},
        {'requesting_agent': 'agent-other'},
        {'run_id': 'run-forged'},
    ])
    def test_disagreeing_identity_field_is_dropped(self, tmp_path, override):
        result, written = _drain(tmp_path, [_child_finding(**override)])

        assert written == []
        assert result.rejected == 1

    def test_org_claim_is_dropped_when_the_parent_has_no_org(self, tmp_path):
        identity = OutboxIdentity(workflow_id='exec-1', agent_id='agent-A')

        result, written = _drain(tmp_path, [_child_finding(org_id='org-x')], identity=identity)

        assert written == []
        assert result.rejected == 1

    def test_unknown_scope_is_dropped(self, tmp_path):
        result, written = _drain(tmp_path, [_child_finding(scope_evaluated='made-up-scope')])

        assert written == []
        assert result.rejected == 1

    def test_missing_scope_is_dropped(self, tmp_path):
        result, written = _drain(tmp_path, [_child_finding(scope_evaluated=None)])

        assert written == []
        assert result.rejected == 1

    @pytest.mark.parametrize('scope', [
        'worker-tool-dispatch', 'worker-tool-handler',
        'worker-tool-approval', 'tool-target-breaker',
    ])
    def test_fixed_scopes_are_accepted(self, tmp_path, scope):
        result, written = _drain(tmp_path, [_child_finding(scope_evaluated=scope)])

        assert result.written == 1
        assert written[0].scope_evaluated == scope

    def test_authority_unit_id_from_the_parents_snapshot_is_accepted(self, tmp_path):
        identity = OutboxIdentity(
            workflow_id='exec-1', org_id='org-1', agent_id='agent-A',
            allowed_scopes=frozenset({'unit-7'}),
        )

        result, written = _drain(
            tmp_path, [_child_finding(scope_evaluated='unit-7')], identity=identity,
        )

        assert result.written == 1
        assert written[0].scope_evaluated == 'unit-7'

    def test_snapshot_scope_ids_come_from_the_parent_snapshot(self, tmp_path):
        path = _snapshot(tmp_path)

        ids = constitution_gate.snapshot_scope_ids(path)

        assert ids == frozenset(u.unit_id for u in _state().authority_units)

    def test_another_agents_unit_id_is_not_an_accepted_scope(self, tmp_path, capsys):
        """CIT-642: the snapshot (and so the allowed scopes) holds only the
        dispatching agent's reachable units, so a child cannot name a unit
        that belongs to another agent or application."""
        from governance.hierarchy import GovernanceState
        from test_constitution_gate_scope_and_snapshot import _unit_for

        state = GovernanceState(authority_units=[
            _unit_for('own-unit', 'agent-A'),
            _unit_for('fabricator-app-org-b-create-agents', 'fabricator'),
        ])
        path = prepare_governance_snapshot(
            execution_id='exec-1', registry_id=None, agent_id='agent-A',
            load_state_fn=lambda registry_id=None: state,
            execution_lookup_fn=lambda _e: {'executionId': 'exec-1'},
            directory=str(tmp_path),
        )
        identity = OutboxIdentity(
            workflow_id='exec-1', org_id='org-1', agent_id='agent-A',
            allowed_scopes=constitution_gate.snapshot_scope_ids(path),
        )

        result, written = _drain(tmp_path, [
            _child_finding(scope_evaluated='fabricator-app-org-b-create-agents'),
            _child_finding(scope_evaluated='own-unit'),
        ], identity=identity)

        assert [w.scope_evaluated for w in written] == ['own-unit']
        assert result.rejected == 1
        emf = [json.loads(line) for line in capsys.readouterr().out.splitlines()
               if '"_aws"' in line][0]
        assert emf['GovernanceOutboxRejected'] == 1

    def test_forged_line_does_not_stop_the_legitimate_ones(self, tmp_path):
        result, written = _drain(tmp_path, [
            _child_finding(org_id='org-victim'), _child_finding(),
        ])

        assert result.written == 1
        assert result.rejected == 1
        assert len(written) == 1

    def test_forged_finding_id_cannot_be_a_non_uuid(self, tmp_path):
        lines = [json.dumps({**json.loads(_line(_child_finding())), 'findingId': '../x'}) + '\n']

        result, written = _drain(tmp_path, [], lines=lines)

        assert result.written == 1
        assert written[0].finding_id != '../x'

    def test_stale_timestamp_is_replaced_with_the_parents_clock(self, tmp_path):
        stale = _child_finding()
        stale.timestamp = 1.0
        result, written = _drain(tmp_path, [stale])

        assert result.written == 1
        assert abs(written[0].timestamp - time.time()) < 60

    def test_unstamped_drain_without_identity_keeps_the_legacy_workflow_check(self, tmp_path):
        path = tmp_path / 'o.jsonl'
        path.write_text(_line(_child_finding(workflow_id='someone-else')))
        write = MagicMock()

        result = drain_findings_outbox(
            str(path), expected_workflow_id='exec-1', write_finding_fn=write,
        )

        write.assert_not_called()
        assert result.failed == 1
