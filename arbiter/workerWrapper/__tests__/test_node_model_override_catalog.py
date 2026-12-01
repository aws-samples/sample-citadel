"""A workflow node's ``modelOverride`` must pass the same enabled-model-catalog
check that agent-binding model overrides get (finding 01a22e8952fc7a).

At workflow-node dispatch the worker looks the override up in the model
catalog (by modelKey or by inference-profile id, exactly like
``_resolve_runtime_model_id``). A missing or non-``enabled`` model is REFUSED
fail-closed with the existing refusal shape: ``CredentialRefusal`` -> a
``workflow.node.failed`` result whose error is the exception class, a governance
ledger finding, and no subprocess spawn.

All AWS (boto3, subprocess) is mocked; no real network or credentials.
"""

import json
import sys
from unittest.mock import patch, MagicMock

import pytest


_NODE_ENV = {
    'AGENT_CONFIG_TABLE': 'test-table',
    'AGENT_BUCKET_NAME': 'test-bucket',
    'COMPLETION_BUS_NAME': 'citadel-agents-test',
}
_CATALOG_ENV = {'MODEL_CATALOG_TABLE': 'citadel-model-catalog-test'}

_CATALOG_ITEMS = [
    {
        'modelKey': 'm-on',
        'baseModelId': 'vendor.model-on',
        'status': 'enabled',
        'regionProfiles': {'us': 'us.vendor.model-on'},
    },
    {
        'modelKey': 'm-off',
        'baseModelId': 'vendor.model-off',
        'status': 'disabled',
        'regionProfiles': {'us': 'us.vendor.model-off'},
    },
]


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


def _run_node(configuration, *, catalog_items=None, catalog_error=None,
              with_catalog_env=True):
    """Drive process_event with a workflow-node message.

    Returns ``(mock_run, mock_events, mock_load_file, mock_finding,
    catalog_table)``.
    """
    agent_cfg = {'config': {'filename': 'agent.py', 'description': 'Base.',
                            'credentialMode': 'none'}}
    mock_events = MagicMock()
    mock_events.put_events.return_value = {'FailedEntryCount': 0}

    catalog_table = MagicMock()
    if catalog_error is not None:
        catalog_table.scan.side_effect = catalog_error
    else:
        catalog_table.scan.return_value = {
            'Items': _CATALOG_ITEMS if catalog_items is None else catalog_items
        }

    def table_router(name):
        if name == _CATALOG_ENV['MODEL_CATALOG_TABLE']:
            return catalog_table
        return MagicMock()

    env = dict(_NODE_ENV)
    if with_catalog_env:
        env.update(_CATALOG_ENV)

    with patch.dict('os.environ', env):
        if not with_catalog_env:
            # patch.dict does not remove pre-existing keys; make it explicit.
            import os
            os.environ.pop('MODEL_CATALOG_TABLE', None)
        with patch('boto3.resource') as mock_resource, \
                patch('boto3.client', return_value=mock_events):
            mock_resource.return_value.Table.side_effect = table_router
            index = _fresh_index()
            with patch.object(index, 'load_config_from_dynamodb',
                              return_value=agent_cfg), \
                 patch.object(index, '_check_approval_gate'), \
                 patch.object(index, 'get_scoped_credentials', return_value=None), \
                 patch.object(index, 'load_file_from_s3_into_tmp') as mock_load, \
                 patch.object(index, '_prepare_governance_snapshot',
                              return_value=None), \
                 patch.object(index, '_write_credential_refusal_finding') as mock_finding, \
                 patch.object(index, 'run_agent_in_subprocess',
                              return_value='done') as mock_run:
                index.process_event(_msg(configuration), {})

    return mock_run, mock_events, mock_load, mock_finding, catalog_table


def _result_entry(mock_events):
    return mock_events.put_events.call_args.kwargs['Entries'][0]


def _assert_refused(mock_run, mock_events, mock_load, mock_finding, reason):
    mock_run.assert_not_called()
    mock_load.assert_not_called()
    entry = _result_entry(mock_events)
    assert entry['DetailType'] == 'workflow.node.failed'
    # Existing refusal shape: the node-result error is the exception CLASS.
    assert json.loads(entry['Detail']).get('error') == 'CredentialRefusal'
    mock_finding.assert_called_once()
    assert mock_finding.call_args.kwargs['reason'] == reason
    assert mock_finding.call_args.kwargs['agent_id'] == 'agent-A'


class TestNodeModelOverrideCatalogGate:

    def test_disabled_model_key_is_refused_before_any_dispatch_work(self):
        _assert_refused(
            *_run_node({'modelOverride': 'm-off'})[:4],
            reason='MODEL_NOT_ENABLED',
        )

    def test_unknown_model_key_is_refused(self):
        _assert_refused(
            *_run_node({'modelOverride': 'm-nope'})[:4],
            reason='MODEL_NOT_ENABLED',
        )

    def test_disabled_model_given_as_inference_profile_id_is_refused(self):
        _assert_refused(
            *_run_node({'modelOverride': 'us.vendor.model-off'})[:4],
            reason='MODEL_NOT_ENABLED',
        )

    def test_enabled_model_key_runs_and_installs_the_override(self):
        mock_run, mock_events, _, mock_finding, _ = _run_node(
            {'modelOverride': 'm-on'}
        )
        mock_run.assert_called_once()
        mock_finding.assert_not_called()
        assert _result_entry(mock_events)['DetailType'] == 'workflow.node.completed'
        extra_env = mock_run.call_args.args[2]
        assert extra_env['MODEL_OVERRIDE'] == 'm-on'

    def test_enabled_model_given_as_inference_profile_id_runs(self):
        mock_run, mock_events, _, _, _ = _run_node(
            {'modelOverride': 'us.vendor.model-on'}
        )
        mock_run.assert_called_once()
        assert _result_entry(mock_events)['DetailType'] == 'workflow.node.completed'

    def test_catalog_read_failure_is_refused_fail_closed(self):
        _assert_refused(
            *_run_node(
                {'modelOverride': 'm-on'}, catalog_error=RuntimeError('ddb down'),
            )[:4],
            reason='MODEL_CATALOG_UNAVAILABLE',
        )

    def test_catalog_scan_is_paginated_so_a_later_page_entry_is_found(self):
        catalog_table = MagicMock()
        catalog_table.scan.side_effect = [
            {'Items': [_CATALOG_ITEMS[1]], 'LastEvaluatedKey': {'modelKey': 'm-off'}},
            {'Items': [_CATALOG_ITEMS[0]]},
        ]
        agent_cfg = {'config': {'filename': 'agent.py', 'credentialMode': 'none'}}
        mock_events = MagicMock()
        mock_events.put_events.return_value = {'FailedEntryCount': 0}
        with patch.dict('os.environ', {**_NODE_ENV, **_CATALOG_ENV}):
            with patch('boto3.resource') as mock_resource, \
                    patch('boto3.client', return_value=mock_events):
                mock_resource.return_value.Table.side_effect = (
                    lambda name: catalog_table
                    if name == _CATALOG_ENV['MODEL_CATALOG_TABLE'] else MagicMock()
                )
                index = _fresh_index()
                with patch.object(index, 'load_config_from_dynamodb',
                                  return_value=agent_cfg), \
                     patch.object(index, '_check_approval_gate'), \
                     patch.object(index, 'get_scoped_credentials', return_value=None), \
                     patch.object(index, 'load_file_from_s3_into_tmp'), \
                     patch.object(index, '_prepare_governance_snapshot',
                                  return_value=None), \
                     patch.object(index, 'run_agent_in_subprocess',
                                  return_value='done') as mock_run:
                    index.process_event(_msg({'modelOverride': 'm-on'}), {})
        mock_run.assert_called_once()
        assert catalog_table.scan.call_count == 2

    def test_no_override_never_reads_the_catalog(self):
        mock_run, _, _, _, catalog_table = _run_node({})
        mock_run.assert_called_once()
        catalog_table.scan.assert_not_called()

    def test_empty_override_never_reads_the_catalog(self):
        mock_run, _, _, _, catalog_table = _run_node({'modelOverride': ''})
        mock_run.assert_called_once()
        catalog_table.scan.assert_not_called()

    def test_unwired_catalog_table_skips_the_check(self):
        """Parity with the TS check: no MODEL_CATALOG_TABLE -> unwired env, no-op."""
        mock_run, _, _, mock_finding, catalog_table = _run_node(
            {'modelOverride': 'm-off'}, with_catalog_env=False,
        )
        mock_run.assert_called_once()
        mock_finding.assert_not_called()
        catalog_table.scan.assert_not_called()
