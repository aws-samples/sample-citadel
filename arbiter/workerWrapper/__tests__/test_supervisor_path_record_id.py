"""CIT-796 — supervisor-path approval policies match the agent's record id too.

Policies are written against the registry record id (``selector.agentId`` is
an "exact id", docs/GOVERNANCE_POLICY_MODEL.md 9.1).  The Supervisor task
dispatch is keyed by the agent's name, and the worker used to compare a
policy's agent selector with that name only, so a deny or require_approval
policy for the record id never applied.  These tests cover:

* the parent: a policy applies when its agent selector is ``*``, the dispatch
  name or any other id of the same agent (the alias set);
* the wire: every delivered selector names the id the child runs under, so the
  child's own equality check holds;
* the wiring: ``process_event`` passes the record ids it resolved.
"""

from __future__ import annotations

import json
import os
import sys
from unittest.mock import patch

import pytest

_WORKER_DIR = os.path.abspath(os.path.join(os.path.dirname(__file__), '..'))
if _WORKER_DIR not in sys.path:
    sys.path.insert(0, _WORKER_DIR)

os.environ.setdefault('AGENT_CONFIG_TABLE', 'fake-table')
os.environ.setdefault('AGENT_BUCKET_NAME', 'fake-bucket')
os.environ.setdefault('COMPLETION_BUS_NAME', 'fake-bus')
os.environ.setdefault('CREDENTIAL_VENDER_FUNCTION', '')

import index  # noqa: E402
from governance.approval_policy import (  # noqa: E402
    PolicyContext,
    parse_policies,
    resolve_risk_class,
    selector_matches,
)
from governed_tool_handler import record_governance_decision  # noqa: E402
from supervisor_path_policy import (  # noqa: E402
    SupervisorPolicyResult,
    evaluate_supervisor_path_policies,
)

NAME = 'my-agent'
RECORD_ID = 'rec-7d1c9a'
OTHER_RECORD_ID = 'rec-other'
ORG = 'org-1'


class _State:
    def __init__(self, mode='strict'):
        self.enforcement_mode = mode


def _row(policy_id, *, agent, tool='shell', action='deny', org=ORG, risk='*'):
    return {
        'orgId': org,
        'policyId': policy_id,
        'version': 1,
        'enabled': True,
        'priority': 500,
        'selector': {'agentId': agent, 'toolName': tool, 'riskClass': risk},
        'action': action,
    }


def _evaluate(rows, *, agent_ids=None, declared=('shell',), mode='strict', findings=None):
    kwargs = {} if agent_ids is None else {'agent_ids': agent_ids}
    return evaluate_supervisor_path_policies(
        agent_id=NAME,
        declared_tools=list(declared),
        org_id=ORG,
        workflow_id='wf-1',
        enabled=True,
        load_policies_fn=lambda org: rows,
        load_state_fn=lambda org: _State(mode),
        write_finding_fn=(findings.append if findings is not None else (lambda f: None)),
        emit_would_block_fn=lambda n: None,
        **kwargs,
    )


# ---------------------------------------------------------------------------
# parent: the alias set
# ---------------------------------------------------------------------------
class TestParentMatchesTheRecordId:
    def test_a_deny_policy_for_the_record_id_denies_the_tool_and_writes_a_finding(self):
        findings = []
        result = _evaluate(
            [_row('p-id', agent=RECORD_ID)],
            agent_ids={NAME, RECORD_ID},
            findings=findings,
        )
        assert result.denied_tools == ('shell',)
        assert len(findings) == 1

    def test_a_require_approval_policy_for_the_record_id_is_refused_the_same_way(self):
        findings = []
        result = _evaluate(
            [_row('p-req', agent=RECORD_ID, action='require_approval')],
            agent_ids={NAME, RECORD_ID},
            findings=findings,
        )
        assert result.denied_tools == ('shell',)
        assert [m.action for m in result.matches] == ['require_approval']
        assert len(findings) == 1

    def test_a_policy_for_a_second_alias_applies(self):
        result = _evaluate(
            [_row('p-canon', agent=RECORD_ID)],
            agent_ids=[NAME, 'pointer-id', RECORD_ID],
        )
        assert result.denied_tools == ('shell',)

    def test_a_policy_typed_with_the_name_still_applies(self):
        result = _evaluate([_row('p-name', agent=NAME)], agent_ids={NAME, RECORD_ID})
        assert result.denied_tools == ('shell',)

    def test_without_aliases_the_name_is_the_only_id_as_before(self):
        result = _evaluate([_row('p-id', agent=RECORD_ID)])
        assert result.denied_tools == ()
        assert result.selectors == ()

    def test_a_policy_for_another_record_id_does_not_apply(self):
        result = _evaluate(
            [_row('p-other', agent=OTHER_RECORD_ID)],
            agent_ids={NAME, RECORD_ID},
        )
        assert result.denied_tools == ()
        assert result.selectors == ()

    def test_another_organisations_policy_does_not_apply(self):
        result = _evaluate(
            [_row('p-foreign', agent=RECORD_ID, org='org-2')],
            agent_ids={NAME, RECORD_ID},
        )
        assert result.denied_tools == ()
        assert result.selectors == ()

    @pytest.mark.parametrize('empty', [None, '', '   ', 7])
    def test_empty_and_non_string_aliases_are_ignored(self, empty):
        result = _evaluate(
            [_row('p-other', agent=OTHER_RECORD_ID)],
            agent_ids={NAME, RECORD_ID, empty} if empty != 7 else [NAME, RECORD_ID, 7],
        )
        assert result.denied_tools == ()

    def test_a_wildcard_alias_does_not_widen_a_policy(self):
        # An agent whose record id is ``*`` must not make every policy apply.
        result = _evaluate(
            [_row('p-other', agent=OTHER_RECORD_ID)],
            agent_ids={NAME, '*'},
        )
        assert result.denied_tools == ()
        assert result.selectors == ()

    def test_shadow_mode_counts_the_would_block_and_denies_nothing(self):
        counted = []
        findings = []
        result = evaluate_supervisor_path_policies(
            agent_id=NAME,
            agent_ids={NAME, RECORD_ID},
            declared_tools=['shell'],
            org_id=ORG,
            workflow_id='wf-1',
            enabled=True,
            load_policies_fn=lambda org: [_row('p-id', agent=RECORD_ID)],
            load_state_fn=lambda org: _State('shadow'),
            write_finding_fn=findings.append,
            emit_would_block_fn=counted.append,
        )
        assert counted == [1]
        assert result.denied_tools == ()
        assert findings == []

    def test_a_wildcard_policy_keeps_applying(self):
        result = _evaluate([_row('p-star', agent='*')], agent_ids={NAME, RECORD_ID})
        assert result.denied_tools == ('shell',)
        assert [s['agentId'] for s in result.selectors] == ['*']


# ---------------------------------------------------------------------------
# wire: selectors carry the id the child runs under
# ---------------------------------------------------------------------------
class TestWireSelectorsUseTheChildsId:
    def test_the_selector_for_a_record_id_policy_carries_the_dispatch_name(self):
        result = _evaluate(
            [_row('p-id', agent=RECORD_ID, tool='delete_*')],
            agent_ids={NAME, RECORD_ID},
            declared=[],
        )
        assert [s['agentId'] for s in result.selectors] == [NAME]
        assert [s['policyId'] for s in result.selectors] == ['p-id']

    def test_the_child_refuses_a_call_the_record_id_policy_covers(self):
        result = _evaluate(
            [_row('p-id', agent=RECORD_ID, tool='delete_*')],
            agent_ids={NAME, RECORD_ID},
            declared=[],
        )
        with patch.dict(os.environ), patch('governed_tool_handler.write_finding'):
            os.environ['DENIED_TOOL_SELECTORS'] = json.dumps(list(result.selectors))
            blocked, _result = record_governance_decision(
                'delete_records',
                'tu-1',
                agent_id=NAME,
                workflow_id='wf-1',
                denied_tools=set(),
            )
        assert blocked is True

    def test_a_wire_selector_matches_by_the_childs_own_equality_check(self):
        result = _evaluate(
            [_row('p-id', agent=RECORD_ID, tool='delete_*')],
            agent_ids={NAME, RECORD_ID},
            declared=[],
        )
        policies, _ = parse_policies(
            [_row('p-id', agent=result.selectors[0]['agentId'], tool='delete_*')]
        )
        context = PolicyContext(
            agent_id=NAME,
            tool_name='delete_records',
            risk_class=resolve_risk_class('delete_records'),
            org_id=ORG,
        )
        assert selector_matches(policies[0].selector, context)

    def test_a_wildcard_selector_stays_a_wildcard_on_the_wire(self):
        result = _evaluate(
            [_row('p-star', agent='*', tool='delete_*')],
            agent_ids={NAME, RECORD_ID},
            declared=[],
        )
        assert [s['agentId'] for s in result.selectors] == ['*']


# ---------------------------------------------------------------------------
# wiring: process_event passes the ids it resolved
# ---------------------------------------------------------------------------
def _agent_item(**extra):
    item = {
        'config': json.dumps(
            {
                'tools': ['safe_tool'],
                'filename': 'agent.zip',
                'description': 'test agent',
                'credentialMode': 'none',
            }
        )
    }
    item.update(extra)
    return item


def _event():
    return {
        'orchestration_id': 'orch-1',
        'agent_use_id': 'use-1',
        'agent_input': {'x': 1},
        'node': NAME,
        'orgId': ORG,
    }


def _run(item, rows):
    def real_evaluate(**kwargs):
        return evaluate_supervisor_path_policies(
            load_policies_fn=lambda org: rows,
            load_state_fn=lambda org: _State('strict'),
            write_finding_fn=lambda f: None,
            emit_would_block_fn=lambda n: None,
            **kwargs,
        )

    with patch.object(index, 'load_config_from_dynamodb', return_value=item), \
         patch.object(index, 'get_scoped_credentials', return_value={}), \
         patch.object(index, 'load_file_from_s3_into_tmp'), \
         patch.object(index, 'run_agent_in_subprocess', return_value='ok'), \
         patch.object(index, 'post_task_complete'), \
         patch.object(index, '_check_approval_gate'), \
         patch.object(index, '_approval_policies_enabled', return_value=True), \
         patch.object(
             index, 'evaluate_supervisor_path_policies', side_effect=real_evaluate
         ) as evaluate, \
         patch.object(
             index, 'build_subprocess_env', wraps=index.build_subprocess_env
         ) as build_env, \
         patch.object(index, 'TOOLS_CONFIG_TABLE', 'fake-tools-table'), \
         patch.object(index, 'load_tool_configs', return_value=[]), \
         patch('common.tenant_guard.require_same_org'):
        index.process_event(_event(), {})
    return evaluate, build_env


class TestProcessEventPassesTheResolvedIds:
    def test_the_canonical_record_id_reaches_the_policy_phase(self):
        # load_config_from_dynamodb replaces ``agentId`` with the record id
        # when it follows a pointer and keeps the pointer's own id beside it.
        item = _agent_item(agentId=RECORD_ID, _canonicalRecordId=RECORD_ID)
        evaluate, _ = _run(item, [])
        kwargs = evaluate.call_args.kwargs
        assert kwargs['agent_id'] == NAME
        assert set(kwargs['agent_ids']) == {RECORD_ID}

    def test_no_blank_alias_is_passed(self):
        item = _agent_item(agentId='  ', _canonicalRecordId=None)
        evaluate, _ = _run(item, [])
        assert set(evaluate.call_args.kwargs['agent_ids']) == set()

    def test_a_record_id_policy_denies_the_tool_and_reaches_the_child(self):
        item = _agent_item(agentId=RECORD_ID, _canonicalRecordId=RECORD_ID)
        rows = [
            _row('p-id', agent=RECORD_ID, tool='shell'),
            _row('p-glob', agent=RECORD_ID, tool='delete_*'),
        ]
        _, build_env = _run(item, rows)
        kwargs = build_env.call_args.kwargs
        assert 'shell' in set(kwargs['denied_tools'])
        assert {s['agentId'] for s in kwargs['denied_tool_selectors']} == {NAME}

    def test_a_policy_for_another_record_id_denies_nothing(self):
        item = _agent_item(agentId=RECORD_ID, _canonicalRecordId=RECORD_ID)
        _, build_env = _run(item, [_row('p-other', agent=OTHER_RECORD_ID)])
        kwargs = build_env.call_args.kwargs
        assert 'shell' not in set(kwargs.get('denied_tools') or ())
        assert not kwargs['denied_tool_selectors']


def test_the_default_result_type_is_unchanged():
    assert SupervisorPolicyResult().selectors == ()
