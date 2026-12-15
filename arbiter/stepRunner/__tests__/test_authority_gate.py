"""The Step Runner evaluates the authority graph for each node dispatch (CIT-817).

Before this change the Step Runner dispatched a workflow node's agent after the
release and record-approval gates only: the authority-graph engine (case law,
authority units, composition contracts, constitutional layers) that the
Supervisor runs in ``governed_process_agent_call`` never saw a workflow node, so
a strict-mode DENY or ESCALATE never applied to it.

``_check_authority_gate`` now evaluates the same engine, on the request the
Supervisor would build for the same agent, and records a finding. It runs in its
own staged mode (``DISPATCH_AUTHORITY_MODE_PARAMETER``), not in the shared
governance mode: ``strict`` refuses, ``shadow`` and ``permissive`` record the
finding and a would-block count and dispatch.
"""
import contextlib
import json
import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(__file__), '..'))

from types import SimpleNamespace
from unittest.mock import MagicMock, patch

import pytest

WORKFLOW_ID = 'wf-1'
EXECUTION_ID = 'exec-1'
RECORD_ID = 'rec-1'
AGENT_NAME = 'Billing Agent'
ORG = 'org-a'
APP = 'app-1'
NODE = {'id': 'n0', 'agentId': RECORD_ID, 'data': {}}


@pytest.fixture(autouse=True)
def _env(monkeypatch):
    for key in ('RELEASE_DISPATCH_ENVIRONMENT', 'RELEASE_DEFAULT_ORG_ID',
                'REGISTRY_ENABLED', 'REGISTRY_ID'):
        monkeypatch.delenv(key, raising=False)
    monkeypatch.setenv('WORKER_QUEUE_URL', 'https://sqs.fake/worker-queue')


@pytest.fixture
def real_gate(real_authority_gate):
    """The real ``_check_authority_gate`` (the autouse conftest default is a no-op)."""
    return real_authority_gate


def _models():
    import executor
    return executor._gov_pkg.models


def _unit(agent_id='supervisor', decision_type='invoke_agent', domain='*', unit_id='u-1'):
    m = _models()
    return m.AuthorityUnit(
        unit_id=unit_id, agent_id=agent_id,
        scope=m.AuthorityScope(decision_type=decision_type, domain=domain),
    )


def _case_law(pattern, resolution, case_id='case-1'):
    m = _models()
    return m.CaseLawEntry(
        case_id=case_id, pattern=pattern, resolution=resolution,
        encoded_at='2026-01-01T00:00:00Z', encoded_by='test',
    )


def _constitution():
    """The seeded global layer: an audit record and no scope expansion."""
    return _models().ConstitutionalLayer(layer_id='global-constitution', rules=[
        {'field': 'audit.record_produced', 'operator': 'eq', 'value': True},
        {'field': 'scope.expansion_under_unconfirmed_state', 'operator': 'eq', 'value': False},
    ])


def _state(units=None, case_law=None, layers=None, shared_mode='strict'):
    import executor
    return executor._gov_pkg.hierarchy.GovernanceState(
        authority_units=[_unit()] if units is None else units,
        composition_contracts=[],
        case_law=case_law or [],
        constitutional_layers=[_constitution()] if layers is None else layers,
        enforcement_mode=shared_mode,
        effective_at=None,
    )


def _exec_item(**overrides):
    item = {
        'executionId': EXECUTION_ID, 'workflowId': WORKFLOW_ID, 'status': 'running',
        'orgId': ORG, 'appId': APP, 'runId': 'run-1',
        'nodeResults': {'n0': {'status': 'pending'}},
    }
    item.update(overrides)
    return item


def _agent_row(**overrides):
    row = {
        'agentId': RECORD_ID, 'orgId': ORG,
        'config': json.dumps({'name': AGENT_NAME, 'domain': 'payments'}),
    }
    row.update(overrides)
    return row


_UNSET = object()


def _run_gate(gate, *, mode='strict', state=_UNSET, exec_item=_UNSET, agent_row=_UNSET,
              state_error=None, exec_error=None, row_error=None, engine_error=None,
              write_error=None, org_id=ORG, run_id='run-1'):
    """Run the gate with every dependency replaced; returns what it saw."""
    import executor
    load_state = MagicMock(
        side_effect=state_error,
        return_value=_state() if state is _UNSET else state,
    )
    exec_table = MagicMock()
    if exec_error is not None:
        exec_table.get_item.side_effect = exec_error
    else:
        item = _exec_item() if exec_item is _UNSET else exec_item
        exec_table.get_item.return_value = {'Item': item} if item is not None else {}
    mode_reader = MagicMock(return_value=mode)
    write = MagicMock(side_effect=write_error)
    metric = MagicMock()
    row = _agent_row() if agent_row is _UNSET else agent_row
    read_row = MagicMock(side_effect=row_error, return_value=row)
    engine_patch = (
        patch.object(executor, 'GovernanceEngine', MagicMock(side_effect=engine_error))
        if engine_error is not None else contextlib.nullcontext()
    )
    with patch.object(executor, 'load_governance_state', load_state), \
         patch.object(executor, 'resolve_dispatch_authority_mode', mode_reader), \
         patch.object(executor, '_executions_table', exec_table), \
         patch.object(executor, '_read_agent_row', read_row), \
         patch.object(executor, 'write_finding', write), \
         patch.object(executor, '_emit_authority_dispatch_metric', metric), \
         engine_patch:
        result = gate(RECORD_ID, WORKFLOW_ID, EXECUTION_ID, org_id=org_id, run_id=run_id)
    return SimpleNamespace(
        result=result, load_state=load_state, exec_table=exec_table,
        mode_reader=mode_reader, write=write, metric=metric,
    )


def _finding(run):
    assert run.write.call_count == 1
    return run.write.call_args.args[0]


# ---------------------------------------------------------------------------
# The attack: a node whose agent no authority covers, dispatched in strict mode.
# ---------------------------------------------------------------------------


class TestStrictRefusesWhatTheEngineDenies:
    def test_a_node_no_authority_unit_covers_is_refused(self, real_gate):
        run = _run_gate(real_gate, state=_state(units=[]))

        refused, reason = run.result
        assert refused is True
        assert reason == 'authority_denied:residual_authority_denial:no_scope_covers_action'

    def test_the_refusal_is_recorded_as_a_deny_finding(self, real_gate):
        run = _run_gate(real_gate, state=_state(units=[]))

        finding = _finding(run)
        assert finding.decision == _models().ArbitrationDecision.DENY
        assert finding.residual_authority_denial is True

    def test_a_case_law_deny_for_the_agent_refuses_it(self, real_gate):
        law = _case_law({'target_agent_id': AGENT_NAME}, _models().ArbitrationDecision.DENY)
        run = _run_gate(real_gate, state=_state(case_law=[law]))

        assert run.result == (True, 'authority_denied:case_law:case-1')

    def test_a_case_law_escalate_refuses_the_node_with_an_escalation_reason(self, real_gate):
        law = _case_law({'target_agent_id': AGENT_NAME}, _models().ArbitrationDecision.ESCALATE)
        run = _run_gate(real_gate, state=_state(case_law=[law]))

        assert run.result == (True, 'authority_escalation_required:case_law:case-1')

    def test_a_case_law_halt_refuses_the_node_with_an_escalation_reason(self, real_gate):
        law = _case_law({'target_agent_id': AGENT_NAME}, _models().ArbitrationDecision.HALT)
        run = _run_gate(real_gate, state=_state(case_law=[law]))

        assert run.result == (True, 'authority_escalation_required:case_law:case-1')

    def test_a_covered_agent_is_permitted(self, real_gate):
        run = _run_gate(real_gate)

        assert run.result == (False, None)
        assert _finding(run).decision == _models().ArbitrationDecision.PERMIT

    def test_a_missing_execution_record_violates_the_audit_invariant(self, real_gate):
        run = _run_gate(real_gate, exec_item=None)

        refused, reason = run.result
        assert refused is True
        assert reason.startswith('authority_denied:constitutional_review:global-constitution')
        assert 'audit.record_produced' in reason

    def test_a_parked_execution_violates_the_scope_invariant(self, real_gate):
        run = _run_gate(real_gate, exec_item=_exec_item(status='awaiting_approval'))

        refused, reason = run.result
        assert refused is True
        assert 'scope.expansion_under_unconfirmed_state' in reason

    def test_a_running_execution_passes_the_constitution(self, real_gate):
        run = _run_gate(real_gate, exec_item=_exec_item(status='running'))

        assert run.result == (False, None)


# ---------------------------------------------------------------------------
# Shadow and permissive: the same evaluation, nothing refused.
# ---------------------------------------------------------------------------


class TestShadowRecordsAndDispatches:
    @pytest.mark.parametrize('mode', ['shadow', 'permissive'])
    def test_a_denied_node_dispatches(self, real_gate, mode):
        run = _run_gate(real_gate, mode=mode, state=_state(units=[]))

        assert run.result == (False, None)

    @pytest.mark.parametrize('mode', ['shadow', 'permissive'])
    def test_the_finding_is_still_written(self, real_gate, mode):
        run = _run_gate(real_gate, mode=mode, state=_state(units=[]))

        assert _finding(run).decision == _models().ArbitrationDecision.DENY

    @pytest.mark.parametrize('mode', ['shadow', 'permissive'])
    def test_the_would_block_is_counted(self, real_gate, mode):
        run = _run_gate(real_gate, mode=mode, state=_state(units=[]))

        kwargs = run.metric.call_args.kwargs
        assert kwargs['mode'] == mode
        assert kwargs['outcome'] == 'proceed'
        assert kwargs['would_block'] is True

    def test_a_permitted_node_is_not_counted_as_would_block(self, real_gate):
        run = _run_gate(real_gate, mode='shadow')

        assert run.metric.call_args.kwargs['would_block'] is False

    def test_strict_records_a_refusal_as_refused(self, real_gate):
        run = _run_gate(real_gate, mode='strict', state=_state(units=[]))

        kwargs = run.metric.call_args.kwargs
        assert kwargs['mode'] == 'strict'
        assert kwargs['outcome'] == 'refused'
        assert kwargs['would_block'] is False

    def test_the_shared_governance_mode_does_not_decide(self, real_gate):
        """The shared mode is strict in dev; the gate follows its own parameter."""
        run = _run_gate(real_gate, mode='shadow', state=_state(units=[], shared_mode='strict'))

        assert run.result == (False, None)

    def test_the_gate_mode_decides_when_the_shared_mode_is_shadow(self, real_gate):
        run = _run_gate(real_gate, mode='strict', state=_state(units=[], shared_mode='shadow'))

        assert run.result[0] is True


# ---------------------------------------------------------------------------
# The request is the one the Supervisor builds for the same agent.
# ---------------------------------------------------------------------------


class TestTheRequestMatchesTheSupervisorsDispatch:
    def test_the_requester_is_the_supervisors_default_requester(self, real_gate):
        """Units bound to ``supervisor`` cover a node dispatch; others do not."""
        covered = _run_gate(real_gate, state=_state(units=[_unit(agent_id='supervisor')]))
        uncovered = _run_gate(real_gate, state=_state(units=[_unit(agent_id='someone-else')]))

        assert covered.result == (False, None)
        assert uncovered.result[0] is True
        assert _finding(covered).requesting_agent == 'supervisor'

    def test_the_target_is_the_agent_name_from_the_agents_config(self, real_gate):
        run = _run_gate(real_gate)

        assert _finding(run).target_agent == AGENT_NAME

    def test_the_domain_comes_from_the_agents_config(self, real_gate):
        in_domain = _run_gate(real_gate, state=_state(units=[_unit(domain='payments')]))
        other_domain = _run_gate(real_gate, state=_state(units=[_unit(domain='hr')]))

        assert in_domain.result == (False, None)
        assert other_domain.result[0] is True

    def test_an_agent_without_a_domain_is_in_the_default_domain(self, real_gate):
        row = _agent_row(config=json.dumps({'name': AGENT_NAME}))
        run = _run_gate(real_gate, agent_row=row, state=_state(units=[_unit(domain='default')]))

        assert run.result == (False, None)

    def test_an_agent_row_without_a_name_falls_back_to_the_record_id(self, real_gate):
        run = _run_gate(real_gate, agent_row=_agent_row(config=json.dumps({})))

        assert _finding(run).target_agent == RECORD_ID

    def test_a_missing_agent_row_is_evaluated_under_the_record_id(self, real_gate):
        run = _run_gate(real_gate, agent_row=None)

        assert _finding(run).target_agent == RECORD_ID

    def test_the_action_is_invoke_agent(self, real_gate):
        run = _run_gate(real_gate, state=_state(units=[_unit(decision_type='execute_tool')]))

        assert run.result[0] is True

    def test_the_workflow_id_is_the_workflow_not_the_execution(self, real_gate):
        run = _run_gate(real_gate)

        assert _finding(run).workflow_id == WORKFLOW_ID

    def test_the_state_is_loaded_for_the_execution_org_and_app(self, real_gate):
        run = _run_gate(real_gate)

        run.load_state.assert_called_once_with(registry_id=APP, org_id=ORG)

    def test_an_execution_without_an_app_loads_the_unfiltered_state(self, real_gate):
        run = _run_gate(real_gate, exec_item=_exec_item(appId=''))

        run.load_state.assert_called_once_with(registry_id=None, org_id=ORG)

    def test_the_mode_is_read_for_the_execution_org(self, real_gate):
        run = _run_gate(real_gate)

        run.mode_reader.assert_called_once_with(ORG)

    def test_an_execution_without_an_org_reads_the_mode_without_one(self, real_gate):
        run = _run_gate(real_gate, org_id=None)

        run.mode_reader.assert_called_once_with(None)

    def test_the_execution_row_is_read_consistently(self, real_gate):
        run = _run_gate(real_gate)

        run.exec_table.get_item.assert_called_once_with(
            Key={'executionId': EXECUTION_ID}, ConsistentRead=True,
        )


class TestTheFindingCarriesItsCorrelation:
    def test_the_finding_is_stamped_with_the_org_and_run_id(self, real_gate):
        finding = _finding(_run_gate(real_gate, run_id='run-9'))

        assert finding.org_id == ORG
        assert finding.run_id == 'run-9'

    def test_an_execution_without_an_org_writes_an_orgless_finding(self, real_gate):
        finding = _finding(_run_gate(real_gate, org_id=None))

        assert finding.org_id is None

    def test_a_dispatch_without_a_run_id_writes_no_run_id(self, real_gate):
        finding = _finding(_run_gate(real_gate, run_id=None))

        assert finding.run_id is None


# ---------------------------------------------------------------------------
# Failures: strict refuses, shadow records the would-block and dispatches.
# ---------------------------------------------------------------------------


class TestEvaluationFailures:
    def test_a_failed_state_read_is_refused_in_strict(self, real_gate):
        run = _run_gate(real_gate, state_error=RuntimeError('throttled'))

        assert run.result == (True, 'authority_evaluation_failed')

    def test_a_failed_state_read_dispatches_in_shadow_and_is_counted(self, real_gate):
        run = _run_gate(real_gate, mode='shadow', state_error=RuntimeError('throttled'))

        assert run.result == (False, None)
        assert run.metric.call_args.kwargs['would_block'] is True

    def test_a_failed_execution_read_is_refused_in_strict(self, real_gate):
        run = _run_gate(real_gate, exec_error=RuntimeError('throttled'))

        assert run.result == (True, 'authority_evaluation_failed')

    def test_a_failed_execution_read_dispatches_in_shadow(self, real_gate):
        run = _run_gate(real_gate, mode='shadow', exec_error=RuntimeError('throttled'))

        assert run.result == (False, None)

    def test_a_failed_agent_row_read_is_refused_in_strict(self, real_gate):
        run = _run_gate(real_gate, row_error=RuntimeError('boom'))

        assert run.result == (True, 'authority_evaluation_failed')

    def test_an_engine_error_is_refused_in_strict(self, real_gate):
        run = _run_gate(real_gate, engine_error=ValueError('bad row'))

        assert run.result == (True, 'authority_evaluation_failed')

    def test_a_failed_finding_write_is_refused_in_strict(self, real_gate):
        run = _run_gate(real_gate, write_error=RuntimeError('ledger down'))

        assert run.result == (True, 'authority_finding_write_failed')

    def test_a_failed_finding_write_dispatches_in_shadow_and_is_counted(self, real_gate):
        run = _run_gate(real_gate, mode='shadow', write_error=RuntimeError('ledger down'))

        assert run.result == (False, None)
        assert run.metric.call_args.kwargs['would_block'] is True

    def test_a_denied_node_in_strict_is_not_dispatched_when_the_write_fails(self, real_gate):
        law = _case_law({'target_agent_id': AGENT_NAME}, _models().ArbitrationDecision.DENY)
        run = _run_gate(real_gate, state=_state(case_law=[law]), write_error=RuntimeError('x'))

        assert run.result[0] is True


class TestPackageAvailability:
    def test_a_missing_governance_package_refuses_in_every_mode(self, real_gate):
        import executor
        for mode in ('permissive', 'shadow', 'strict'):
            with patch.object(executor, '_RELEASE_GOVERNANCE_AVAILABLE', False):
                run = _run_gate(real_gate, mode=mode)
            assert run.result == (True, 'authority_governance_package_unavailable')
            run.write.assert_not_called()


# ---------------------------------------------------------------------------
# invoke_node: the attack at the dispatch choke point.
# ---------------------------------------------------------------------------


def _patched_executor():
    import executor
    fake_sqs = MagicMock()
    exec_table = MagicMock()
    exec_table.get_item.return_value = {'Item': _exec_item()}
    ctx = (
        patch.object(executor, '_executions_table', exec_table),
        patch.object(executor, 'events', MagicMock()),
        patch.object(executor, '_get_sqs_client', return_value=fake_sqs),
    )
    return executor, ctx, fake_sqs


def _invoke_with_strict_authority(real_gate, state):
    """Dispatch NODE for an agent the engine denies, with the gate in strict.

    Patches only names that exist before and after this change, plus the new
    names with ``create=True``, so the test runs (and fails) against the old
    executor too.
    """
    executor, ctx, fake_sqs = _patched_executor()
    with ctx[0], ctx[1], ctx[2], \
         patch.object(executor, 'load_governance_state', return_value=state), \
         patch.object(executor, '_read_agent_row', return_value=_agent_row()), \
         patch.object(executor, 'resolve_dispatch_authority_mode',
                      create=True, return_value='strict'), \
         patch.object(executor, 'write_finding', create=True) as write, \
         patch.object(executor, '_emit_authority_dispatch_metric', create=True), \
         patch.object(executor, 'handle_node_failure') as fail:
        executor.invoke_node(
            EXECUTION_ID, WORKFLOW_ID, NODE, {'k': 'v'}, {'cfg': 1},
            run_id='run-1', org_id=ORG,
        )
    return fail, fake_sqs, write


class TestInvokeNodeRefusesAnUnauthorisedAgent:
    def test_a_denied_node_is_failed_and_never_sent_to_the_worker(self, real_gate):
        fail, fake_sqs, _ = _invoke_with_strict_authority(
            real_gate, _state(units=[], shared_mode='shadow'),
        )

        fail.assert_called_once()
        assert fail.call_args.args[:2] == (EXECUTION_ID, 'n0')
        assert fail.call_args.args[2].startswith('authority_denied:')
        fake_sqs.send_message.assert_not_called()

    def test_a_covered_node_is_sent_to_the_worker(self, real_gate):
        fail, fake_sqs, write = _invoke_with_strict_authority(
            real_gate, _state(shared_mode='shadow'),
        )

        fail.assert_not_called()
        fake_sqs.send_message.assert_called_once()
        write.assert_called_once()

    def test_the_authority_gate_runs_before_the_release_and_approval_gates(self, real_gate):
        import executor
        order = []
        executor_, ctx, _ = _patched_executor()
        with ctx[0], ctx[1], ctx[2], \
             patch.object(executor, '_check_authority_gate',
                          side_effect=lambda *a, **k: order.append('authority') or (False, None)), \
             patch.object(executor, '_check_release_gate',
                          side_effect=lambda *a, **k: order.append('release') or (False, None)), \
             patch.object(executor, '_check_approval_gate',
                          side_effect=lambda *a, **k: order.append('approval') or (False, None)):
            executor.invoke_node(EXECUTION_ID, WORKFLOW_ID, NODE, {}, {}, run_id='run-1', org_id=ORG)

        assert order == ['authority', 'release', 'approval']

    def test_the_gate_gets_the_run_id_and_org_of_the_execution(self, real_gate):
        import executor
        executor_, ctx, _ = _patched_executor()
        with ctx[0], ctx[1], ctx[2], \
             patch.object(executor, '_check_authority_gate', return_value=(False, None)) as gate:
            executor.invoke_node(EXECUTION_ID, WORKFLOW_ID, NODE, {}, {}, run_id='run-7', org_id=ORG)

        gate.assert_called_once_with(
            RECORD_ID, WORKFLOW_ID, EXECUTION_ID, org_id=ORG, run_id='run-7',
        )

    def test_an_authority_refusal_does_not_reach_the_release_gate(self, real_gate):
        import executor
        executor_, ctx, fake_sqs = _patched_executor()
        with ctx[0], ctx[1], ctx[2], \
             patch.object(executor, '_check_authority_gate', return_value=(True, 'authority_denied:x')), \
             patch.object(executor, '_check_release_gate') as release, \
             patch.object(executor, 'handle_node_failure') as fail:
            executor.invoke_node(EXECUTION_ID, WORKFLOW_ID, NODE, {}, {}, run_id='run-1', org_id=ORG)

        release.assert_not_called()
        fail.assert_called_once_with(EXECUTION_ID, 'n0', 'authority_denied:x')
        fake_sqs.send_message.assert_not_called()
