"""The seeder handler writes a seed release and pointer for each seeded agent (CIT-744).

Runs the real ``handler`` against moto tables for agents, releases and pointers.
The registry seam is replaced by a fixed record id per agent, so the rows are
keyed the way a deployed environment keys them.
"""

import os
import sys
from unittest.mock import MagicMock, patch

import boto3
import pytest

try:
    from moto import mock_aws
except ImportError:  # pragma: no cover
    pytest.skip('moto not installed', allow_module_level=True)

sys.path.insert(0, os.path.join(os.path.dirname(__file__), '..'))

os.environ.setdefault('AGENT_CONFIG_TABLE', 'fake-agent-table')
os.environ.setdefault('WORKER_QUEUE_URL', 'https://sqs.fake/worker')
os.environ.setdefault('FABRICATOR_QUEUE_URL', 'https://sqs.fake/fabricator')

import index  # noqa: E402
from index import handler  # noqa: E402

AGENTS = 'agents-moto'
RELEASES = 'releases-moto'
POINTERS = 'pointers-moto'
ALL_ORGS = 'All Organizations'

RECORD_IDS = {
    'fabricator': 'rec-fabricator',
    'demo-echo-agent': 'rec-echo',
    'demo-router-agent': 'rec-router',
    'smoke-idempotency-agent': 'rec-smoke',
}


def _create_tables(res):
    res.create_table(
        TableName=AGENTS,
        KeySchema=[{'AttributeName': 'agentId', 'KeyType': 'HASH'}],
        AttributeDefinitions=[{'AttributeName': 'agentId', 'AttributeType': 'S'}],
        BillingMode='PAY_PER_REQUEST',
    )
    res.create_table(
        TableName=RELEASES,
        KeySchema=[{'AttributeName': 'releaseId', 'KeyType': 'HASH'}],
        AttributeDefinitions=[{'AttributeName': 'releaseId', 'AttributeType': 'S'}],
        BillingMode='PAY_PER_REQUEST',
    )
    res.create_table(
        TableName=POINTERS,
        KeySchema=[
            {'AttributeName': 'orgId', 'KeyType': 'HASH'},
            {'AttributeName': 'agentTargetId_environment', 'KeyType': 'RANGE'},
        ],
        AttributeDefinitions=[
            {'AttributeName': 'orgId', 'AttributeType': 'S'},
            {'AttributeName': 'agentTargetId_environment', 'AttributeType': 'S'},
        ],
        BillingMode='PAY_PER_REQUEST',
    )


def _record_info(agent_id, *_a, **_kw):
    return {
        'recordId': RECORD_IDS[agent_id],
        'status': 'APPROVED',
        'createdAt': '2026-12-09T00:00:00Z',
    }


def _run(res, *, smoke=False, worker_url='https://sqs.fake/worker',
         release_env=True, extra_env=None):
    env = {
        'AGENT_CONFIG_TABLE': AGENTS,
        'WORKER_QUEUE_URL': worker_url,
        'FABRICATOR_QUEUE_URL': 'https://sqs.fake/fabricator',
        'AWS_DEFAULT_REGION': 'us-east-1',
    }
    if release_env:
        env.update({
            'AGENT_RELEASES_TABLE': RELEASES,
            'ENVIRONMENT_RELEASE_POINTERS_TABLE': POINTERS,
            'RELEASE_DISPATCH_ENVIRONMENT': 'DEV',
        })
    if smoke:
        env['SMOKE_FIXTURES_ENABLED'] = 'true'
    env.update(extra_env or {})
    event = {
        'RequestType': 'Create',
        'ResponseURL': 'https://cfn-response.example.com/callback',
        'StackId': 'arn:aws:cloudformation:us-east-1:123456789012:stack/s',
        'RequestId': 'req-1',
        'LogicalResourceId': 'SeedAgentConfigResource',
    }
    with patch.dict(os.environ, env), \
         patch.object(index, 'SMOKE_FIXTURES_ENABLED', smoke), \
         patch.object(index, 'AUTHORITY_UNITS_TABLE', None), \
         patch.object(index, 'CONSTITUTIONAL_LAYERS_TABLE', None), \
         patch.object(index, '_seed_agent_registry_record', side_effect=_record_info), \
         patch('index.boto3') as mock_boto3, \
         patch('cfnresponse.send') as send:
        if not release_env:
            for key in ('AGENT_RELEASES_TABLE', 'ENVIRONMENT_RELEASE_POINTERS_TABLE',
                        'RELEASE_DISPATCH_ENVIRONMENT'):
                os.environ.pop(key, None)
        mock_boto3.resource.return_value = res
        mock_boto3.client.return_value = MagicMock()
        handler(event, type('Ctx', (), {'log_stream_name': 's'})())
    return send


@pytest.fixture
def res():
    with mock_aws():
        resource = boto3.Session(region_name='us-east-1').resource('dynamodb')
        _create_tables(resource)
        yield resource


def _pointers(res):
    return res.Table(POINTERS).scan()['Items']


def _releases(res):
    return res.Table(RELEASES).scan()['Items']


def _pointer(res, target):
    return res.Table(POINTERS).get_item(Key={
        'orgId': ALL_ORGS, 'agentTargetId_environment': f'{target}#DEV',
    }).get('Item')


class TestHandlerSeedsReleases:
    def test_each_seeded_system_agent_gets_a_pointer_under_the_sentinel(self, res):
        send = _run(res)

        assert send.call_args[0][2] == 'SUCCESS'
        for name, record_id in RECORD_IDS.items():
            if name == 'smoke-idempotency-agent':
                continue
            assert _pointer(res, record_id) is not None, name
            assert _pointer(res, name) is not None, name

    def test_each_pointer_resolves_to_a_seed_release(self, res):
        _run(res)

        by_id = {r['releaseId']: r for r in _releases(res)}
        for pointer in _pointers(res):
            release = by_id[pointer['releaseId']]
            assert release['orgId'] == ALL_ORGS
            assert release['evidenceType'] == 'seed'

    def test_three_agents_give_three_releases(self, res):
        _run(res)

        assert len(_releases(res)) == 3
        assert len(_pointers(res)) == 6

    def test_the_smoke_fixture_agent_is_seeded_only_when_it_is_enabled(self, res):
        _run(res)
        assert _pointer(res, 'rec-smoke') is None

        _run(res, smoke=True)
        assert _pointer(res, 'rec-smoke') is not None
        assert _pointer(res, 'smoke-idempotency-agent') is not None

    def test_a_second_run_with_the_same_content_writes_nothing(self, res):
        _run(res)
        releases = _releases(res)
        pointers = sorted(_pointers(res), key=lambda p: p['agentTargetId'])

        _run(res)

        assert _releases(res) == releases
        assert sorted(_pointers(res), key=lambda p: p['agentTargetId']) == pointers

    def test_changed_content_moves_the_pointer_of_that_agent_only(self, res):
        _run(res)
        before_fab = _pointer(res, 'rec-fabricator')
        before_echo = _pointer(res, 'rec-echo')

        _run(res, worker_url='https://sqs.fake/worker-2')

        assert _pointer(res, 'rec-fabricator') == before_fab
        moved = _pointer(res, 'rec-echo')
        assert moved['releaseId'] != before_echo['releaseId']
        assert moved['previousReleaseId'] == before_echo['releaseId']
        assert moved['version'] == 2

    def test_nothing_is_written_under_a_tenant_organisation(self, res):
        _run(res)

        assert {p['orgId'] for p in _pointers(res)} == {ALL_ORGS}
        assert {r['orgId'] for r in _releases(res)} == {ALL_ORGS}


class TestHandlerWithoutReleaseTables:
    def test_unset_release_environment_skips_seeding_and_still_succeeds(self, res):
        send = _run(res, release_env=False)

        assert send.call_args[0][2] == 'SUCCESS'
        assert _pointers(res) == []
        assert _releases(res) == []

    def test_a_missing_environment_value_skips_seeding(self, res):
        env = {'RELEASE_DISPATCH_ENVIRONMENT': ''}
        send = _run(res, extra_env=env)

        assert send.call_args[0][2] == 'SUCCESS'
        assert _pointers(res) == []


class TestAFailedReleaseSeedDoesNotFailTheStack:
    def test_a_denied_release_write_is_reported_and_the_run_succeeds(self, res):
        from botocore.exceptions import ClientError

        real_table = res.Table

        def table(name):
            tbl = real_table(name)
            if name != RELEASES:
                return tbl
            denied = MagicMock()
            denied.put_item.side_effect = ClientError(
                {'Error': {'Code': 'AccessDeniedException', 'Message': 'x'}},
                'PutItem',
            )
            return denied

        wrapped = MagicMock()
        wrapped.Table.side_effect = table

        send = _run(wrapped)

        assert send.call_args[0][2] == 'SUCCESS'
        assert send.call_args[0][3]['seedReleaseErrors'] == 3
