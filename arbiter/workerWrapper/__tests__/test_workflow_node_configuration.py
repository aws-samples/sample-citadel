"""
Worker-side application of per-node workflow configuration (decision 59376546).

The worker consumes exactly TWO keys from the node-dispatch message's merged
``configuration`` dict, reusing the supervisor task path's enforcement
mechanisms verbatim:

* ``systemPromptAddition`` → ``worker_governance.apply_system_prompt_addition``
  appended to the agent config's ``description``.
* ``modelOverride`` → ``MODEL_OVERRIDE`` in the subprocess env via
  ``worker_governance.build_subprocess_env`` (consumed by
  ``agent_runner._install_model_override``).

Validation parity with the supervisor path: only present, NON-EMPTY STRING
values apply (the supervisor path's falsy-skip / None-omit checks). Size caps
(decision 67caf7b0) are enforced INSIDE worker_governance so both paths get
them: systemPromptAddition is capped at 4000 chars (env
WORKER_MAX_PROMPT_ADDITION_CHARS, fallback 4000 on missing/invalid) and
modelOverride at 256 chars — oversized values are SKIPPED entirely with a
WARN, never truncated, and the node still executes. Unknown keys (including
the explicitly deferred ``toolRestrictions``) are IGNORED. Malformed
configuration values never fail the node — a WARN is logged and the node
executes without overrides. An empty configuration leaves behaviour
byte-identical to the pre-feature path.

Wire note: a non-dict ``configuration`` on the SQS message itself is rejected
by the shared contract parser (existing, pinned behaviour — no wire change).
The worker's ``extract_node_overrides`` helper is additionally tolerant of
JSON-string / None / garbage arguments for defensive parity.

All AWS (boto3, subprocess) is mocked; no real network or credentials.
"""

import json
import logging
import sys
from unittest.mock import patch, MagicMock

import pytest


_NODE_ENV = {
    'AGENT_CONFIG_TABLE': 'test-table',
    'AGENT_BUCKET_NAME': 'test-bucket',
    'COMPLETION_BUS_NAME': 'citadel-agents-test',
}


def _fresh_index():
    sys.modules.pop('index', None)
    import index
    return index


def _msg(configuration):
    return {
        'message_type': 'workflow_node',
        'execution_id': 'exec-1',
        'node_id': 'n0',
        'workflow_id': 'wf-1',
        'agent_id': 'agent-A',
        'input': {'taskDetails': 'do the thing'},
        'configuration': configuration,
    }


def _extract_extra_env(call):
    env = call.kwargs.get('extra_env')
    if env is None and len(call.args) >= 3:
        env = call.args[2]
    return env


def _run_node(configuration, agent_cfg=None, snapshot_path=None, run_error=None,
              build_env_error=None):
    """Drive process_event with a workflow-node message; return
    (mock_run, mock_events, agent_cfg)."""
    if agent_cfg is None:
        agent_cfg = {'config': {'filename': 'agent.py', 'description': 'Base agent.', 'credentialMode': 'none'}}
    mock_events = MagicMock()
    mock_events.put_events.return_value = {'FailedEntryCount': 0}

    with patch.dict('os.environ', _NODE_ENV):
        with patch('boto3.resource'), patch('boto3.client', return_value=mock_events):
            index = _fresh_index()
            with patch.object(index, 'load_config_from_dynamodb',
                              return_value=agent_cfg), \
                 patch.object(index, 'get_scoped_credentials', return_value=None), \
                 patch.object(index, 'load_file_from_s3_into_tmp'), \
                 patch.object(index, '_prepare_governance_snapshot',
                              return_value=snapshot_path), \
                 patch.object(index, 'run_agent_in_subprocess',
                              return_value='done', side_effect=run_error) as mock_run:
                if build_env_error is not None:
                    with patch.object(index, 'build_subprocess_env',
                                      side_effect=build_env_error):
                        index.process_event(_msg(configuration), {})
                else:
                    index.process_event(_msg(configuration), {})

    return mock_run, mock_events, agent_cfg


class TestModelOverrideApplication:
    """modelOverride → MODEL_OVERRIDE subprocess env (supervisor mechanism)."""

    def test_model_override_installed_in_subprocess_env(self):
        mock_run, _, _ = _run_node({'modelOverride': 'us.node-model'})

        extra_env = _extract_extra_env(mock_run.call_args)
        assert extra_env is not None
        # The exact env var agent_runner._install_model_override consumes.
        assert extra_env.get('MODEL_OVERRIDE') == 'us.node-model'
        # Governance triplet still intact (no regression).
        assert extra_env.get('CITADEL_AGENT_ID') == 'agent-A'
        assert extra_env.get('CITADEL_WORKFLOW_ID') == 'exec-1'

    def test_empty_string_model_override_is_skipped(self):
        """Existing validation parity: falsy values never install the env var."""
        mock_run, _, _ = _run_node({'modelOverride': ''})
        extra_env = _extract_extra_env(mock_run.call_args)
        assert 'MODEL_OVERRIDE' not in extra_env


class TestSystemPromptAdditionApplication:
    """systemPromptAddition → apply_system_prompt_addition on description."""

    def test_system_prompt_addition_appended_to_description(self):
        _, _, agent_cfg = _run_node({'systemPromptAddition': 'Be terse.'})
        # Exactly the supervisor-path effect: '\n'-joined append.
        assert agent_cfg['config']['description'] == 'Base agent.\nBe terse.'

    def test_empty_string_addition_leaves_description_unchanged(self):
        """Existing validation parity: falsy addition is a no-op."""
        _, _, agent_cfg = _run_node({'systemPromptAddition': ''})
        assert agent_cfg['config']['description'] == 'Base agent.'

    def test_at_cap_value_is_applied(self):
        """Exactly 4000 chars (the default cap) still applies verbatim."""
        at_cap = 'x' * 4000
        _, _, agent_cfg = _run_node({'systemPromptAddition': at_cap})
        assert agent_cfg['config']['description'] == 'Base agent.\n' + at_cap

    def test_over_cap_value_is_skipped_with_warning_and_node_executes(self, caplog):
        """Decision 67caf7b0: oversized additions are SKIPPED entirely (never
        truncated) with a WARN carrying length + cap; the node still runs."""
        big = 'x' * 100_000
        with caplog.at_level(logging.WARNING):
            mock_run, mock_events, agent_cfg = _run_node({'systemPromptAddition': big})

        # Override skipped — description unchanged, not truncated.
        assert agent_cfg['config']['description'] == 'Base agent.'
        assert 'system_prompt_addition_skipped' in caplog.text
        assert '100000' in caplog.text
        assert '4000' in caplog.text
        # Node executed and completed normally despite the violation.
        mock_run.assert_called_once()
        entry = mock_events.put_events.call_args.kwargs['Entries'][0]
        assert entry['DetailType'] == 'workflow.node.completed'

    def test_over_cap_model_override_is_skipped_and_node_executes(self, caplog):
        """modelOverride > 256 chars: env var never installed, node still runs."""
        with caplog.at_level(logging.WARNING):
            mock_run, mock_events, _ = _run_node({'modelOverride': 'm' * 257})

        extra_env = _extract_extra_env(mock_run.call_args)
        assert 'MODEL_OVERRIDE' not in extra_env
        assert 'model_override_skipped' in caplog.text
        entry = mock_events.put_events.call_args.kwargs['Entries'][0]
        assert entry['DetailType'] == 'workflow.node.completed'


class TestGovernanceSnapshotWiring:
    """The parent loads the constitution gate's reads (subprocess has no
    ambient AWS credentials), hands them over by file, and removes the file."""

    def test_snapshot_path_reaches_subprocess_env_and_is_removed_afterwards(self, tmp_path):
        snap = tmp_path / 'snap.pkl'
        snap.write_bytes(b'x')

        mock_run, _, _ = _run_node({}, snapshot_path=str(snap))

        extra_env = _extract_extra_env(mock_run.call_args)
        assert extra_env['CITADEL_GOVERNANCE_STATE_FILE'] == str(snap)
        assert not snap.exists()

    def test_snapshot_is_removed_even_when_the_subprocess_fails(self, tmp_path):
        snap = tmp_path / 'snap.pkl'
        snap.write_bytes(b'x')

        _, mock_events, _ = _run_node(
            {}, snapshot_path=str(snap), run_error=RuntimeError('agent crashed'),
        )

        assert not snap.exists()
        entry = mock_events.put_events.call_args.kwargs['Entries'][0]
        assert entry['DetailType'] == 'workflow.node.failed'


    def test_snapshot_is_removed_when_dispatch_fails_before_the_subprocess_starts(self, tmp_path):
        snap = tmp_path / 'snap.pkl'
        snap.write_bytes(b'x')

        mock_run, mock_events, _ = _run_node(
            {}, snapshot_path=str(snap), build_env_error=RuntimeError('env build failed'),
        )

        mock_run.assert_not_called()
        assert not snap.exists()
        entry = mock_events.put_events.call_args.kwargs['Entries'][0]
        assert entry['DetailType'] == 'workflow.node.failed'


class TestSnapshotOrganisationOrder:
    """CIT-217 slice 2: the parent resolves the org BEFORE the snapshot, so the
    snapshot carries the org's effective enforcement mode."""

    def _run(self, execution_org, run_id=None):
        calls = []
        mock_events = MagicMock()
        mock_events.put_events.return_value = {'FailedEntryCount': 0}

        def _resolve(execution_id):
            calls.append(('resolve_org', execution_id))
            return execution_org

        def _snapshot(execution_id, org_id=None, *, agent_id, node_id=None,
                      declared_tools=None, run_id=None):
            calls.append(('snapshot', execution_id, org_id))
            calls.append(('snapshot_agent', agent_id))
            calls.append(('snapshot_node', node_id))
            calls.append(('snapshot_declared', declared_tools))
            calls.append(('snapshot_run', run_id))
            return None

        with patch.dict('os.environ', _NODE_ENV):
            with patch('boto3.resource'), patch('boto3.client', return_value=mock_events):
                index = _fresh_index()
                with patch.object(index, 'load_config_from_dynamodb',
                                  return_value={'orgId': execution_org, 'config': {'filename': 'agent.py', 'credentialMode': 'none'}}), \
                     patch.object(index, 'get_scoped_credentials', return_value=None), \
                     patch.object(index, 'load_file_from_s3_into_tmp'), \
                     patch.object(index, '_resolve_execution_org_id', side_effect=_resolve), \
                     patch.object(index, '_prepare_governance_snapshot', side_effect=_snapshot), \
                     patch.object(index, 'run_agent_in_subprocess', return_value='done'):
                    message = _msg({})
                    if run_id:
                        message['runId'] = run_id
                    index.process_event(message, {})
        return calls

    def test_org_is_resolved_before_the_snapshot_and_passed_to_it(self):
        calls = self._run('acme')

        snapshot_at = next(i for i, c in enumerate(calls) if c[0] == 'snapshot')
        assert ('resolve_org', 'exec-1') in calls[:snapshot_at]
        assert calls[snapshot_at] == ('snapshot', 'exec-1', 'acme')

    def test_the_dispatching_agent_id_reaches_the_snapshot(self):
        calls = self._run('acme')

        assert ('snapshot_agent', 'agent-A') in calls

    def test_the_dispatching_node_id_reaches_the_snapshot(self):
        calls = self._run('acme')

        assert ('snapshot_node', 'n0') in calls

    def test_the_declared_tools_reach_the_snapshot_for_the_verdict_table(self):
        calls = self._run('acme')

        assert ('snapshot_declared', []) in calls

    def test_the_run_id_reaches_the_snapshot_for_the_verdict_table(self):
        calls = self._run('acme', run_id='run-1')

        assert ('snapshot_run', 'run-1') in calls

    def test_unresolved_org_reaches_the_snapshot_as_empty(self):
        calls = self._run('')

        assert ('snapshot', 'exec-1', '') in calls


class TestPrepareGovernanceSnapshotForwardsOrg:
    def test_org_id_reaches_the_constitution_gate_snapshot(self, tmp_path):
        seen = {}

        def _prepare(**kwargs):
            seen.update(kwargs)
            return '/tmp/x.pkl'

        with patch.dict('os.environ', _NODE_ENV):
            with patch('boto3.resource'), patch('boto3.client'):
                index = _fresh_index()
                import constitution_gate
                with patch.object(constitution_gate, 'prepare_governance_snapshot', _prepare), \
                     patch.object(index, '_begin_invocation_dir', return_value=str(tmp_path)):
                    path = index._prepare_governance_snapshot(
                        'exec-1', 'acme', agent_id='agent-A', node_id='n0',
                    )

        assert path == '/tmp/x.pkl'
        assert seen['execution_id'] == 'exec-1'
        assert seen['org_id'] == 'acme'
        assert seen['agent_id'] == 'agent-A'
        assert seen['node_id'] == 'n0'


class TestEmptyAndUnknownConfiguration:
    """Empty config → byte-identical behaviour; unknown keys ignored."""

    def test_empty_configuration_builds_todays_exact_env(self):
        mock_run, mock_events, agent_cfg = _run_node({})

        extra_env = dict(_extract_extra_env(mock_run.call_args))
        # The parent-created findings outbox path is per-dispatch (mkstemp).
        assert extra_env.pop('CITADEL_GOVERNANCE_FINDINGS_OUTBOX')
        # Governance triplet PLUS the tool-call idempotency context (PR1):
        # the workflow-node path threads executionId/nodeId so the subprocess
        # can build ledger keys. orgId is resolved server-side and omitted
        # here (no EXECUTIONS_TABLE / RELEASE_DEFAULT_ORG_ID in this test env),
        # which is a legal empty-org case (executionId is globally unique).
        # CITADEL_WORKFLOW_DEFINITION_ID (approval-required tool gating, finding
        # c947aa77) is the reusable workflow-DEFINITION id (msg.workflow_id),
        # threaded so the gate can locate a (org, workflowDef, node, tool)
        # grant. APPROVAL_REQUIRED_TOOLS is omitted (opt-in set empty here).
        assert extra_env == {
            'CITADEL_AGENT_ID': 'agent-A',
            'CITADEL_WORKFLOW_ID': 'exec-1',
            'CITADEL_EXECUTION_ID': 'exec-1',
            'CITADEL_NODE_ID': 'n0',
            'CITADEL_WORKFLOW_DEFINITION_ID': 'wf-1',
            # Constitution gate evidence: the agent declares no tools here
            # (set but empty); CITADEL_RUN_ID is omitted (no run id on msg).
            'CITADEL_DECLARED_TOOLS': '',
        }
        assert agent_cfg['config']['description'] == 'Base agent.'
        # Node completed normally.
        entry = mock_events.put_events.call_args.kwargs['Entries'][0]
        assert entry['DetailType'] == 'workflow.node.completed'

    def test_unknown_keys_including_deferred_tool_restrictions_are_ignored(self):
        mock_run, mock_events, agent_cfg = _run_node({
            'toolRestrictions': ['tool-a'],   # explicitly deferred
            'futureKnob': 42,                 # forward-compat carry-through
        })

        extra_env = _extract_extra_env(mock_run.call_args)
        assert 'MODEL_OVERRIDE' not in extra_env
        assert 'DENIED_TOOLS' not in extra_env
        assert agent_cfg['config']['description'] == 'Base agent.'
        entry = mock_events.put_events.call_args.kwargs['Entries'][0]
        assert entry['DetailType'] == 'workflow.node.completed'


class TestMalformedConfigurationValues:
    """Malformed values → WARN + no overrides + node still executes."""

    def test_non_string_values_warn_and_are_ignored(self, capsys):
        mock_run, mock_events, agent_cfg = _run_node({
            'modelOverride': 123,
            'systemPromptAddition': ['not', 'a', 'string'],
        })

        extra_env = _extract_extra_env(mock_run.call_args)
        assert 'MODEL_OVERRIDE' not in extra_env
        assert agent_cfg['config']['description'] == 'Base agent.'
        # Node still executed and completed — malformed config never raises.
        entry = mock_events.put_events.call_args.kwargs['Entries'][0]
        assert entry['DetailType'] == 'workflow.node.completed'
        # A warning was logged for the ignored values.
        assert 'node_configuration_ignored' in capsys.readouterr().out


class TestExtractNodeOverridesHelper:
    """extract_node_overrides: dict; tolerate JSON string; tolerate None;
    never raise on garbage."""

    @pytest.fixture
    def index(self):
        with patch.dict('os.environ', _NODE_ENV):
            with patch('boto3.resource'), patch('boto3.client'):
                yield _fresh_index()

    def test_dict_configuration_yields_both_overrides(self, index):
        result = index.extract_node_overrides(
            {'modelOverride': 'us.m', 'systemPromptAddition': 'Hi.'}
        )
        assert result == ('us.m', 'Hi.')

    def test_json_string_configuration_is_tolerated(self, index):
        result = index.extract_node_overrides(
            json.dumps({'modelOverride': 'us.m', 'systemPromptAddition': 'Hi.'})
        )
        assert result == ('us.m', 'Hi.')

    def test_none_configuration_yields_no_overrides(self, index):
        assert index.extract_node_overrides(None) == (None, None)

    def test_garbage_string_never_raises(self, index, capsys):
        assert index.extract_node_overrides('not-json{') == (None, None)
        assert 'node_configuration_ignored' in capsys.readouterr().out

    def test_non_object_json_never_raises(self, index, capsys):
        assert index.extract_node_overrides('[1, 2]') == (None, None)
        assert index.extract_node_overrides(42) == (None, None)
        assert 'node_configuration_ignored' in capsys.readouterr().out

    def test_unknown_keys_are_ignored(self, index):
        result = index.extract_node_overrides(
            {'toolRestrictions': ['x'], 'other': 1}
        )
        assert result == (None, None)
