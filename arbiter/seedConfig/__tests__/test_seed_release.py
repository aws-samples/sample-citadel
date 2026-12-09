"""Seed releases for the seeded system agents (CIT-744).

The seeder writes, for each agent it seeds, one release and the pointer of the
current environment, both under the all-organisations scope. The release is
keyed by a content hash of what the seeder deploys for the agent, carries
evidence type ``seed`` and is create-only. These tests run the real boto3
against moto, so the key schemas and the conditional writes are the real ones:
releases are keyed by ``releaseId``; pointers by ``orgId`` and
``agentTargetId_environment`` (``<agentTargetId>#<environment>``), the shapes of
``release-store.ts`` and ``environment-release-pointer-store.ts``.
"""

import json
import os
import sys

import boto3
import pytest

try:
    from moto import mock_aws
except ImportError:  # pragma: no cover
    pytest.skip('moto not installed', allow_module_level=True)

sys.path.insert(0, os.path.join(os.path.dirname(__file__), '..'))

from botocore.exceptions import ClientError  # noqa: E402

from seed_release import (  # noqa: E402
    SEED_EVIDENCE_TYPE,
    SEED_ORG_ID,
    build_deployed_content,
    compute_release_id,
    seed_release_and_pointer,
)

RELEASES = 'releases-moto'
POINTERS = 'pointers-moto'
ENV = 'DEV'
RECORD_ID = 'mjaKkVyqoFGN'
NAME = 'demo-echo-agent'

_REPO_ROOT = os.path.abspath(
    os.path.join(os.path.dirname(__file__), '..', '..', '..')
)


@pytest.fixture
def tables():
    with mock_aws():
        res = boto3.Session(region_name='us-east-1').resource('dynamodb')
        res.create_table(
            TableName=RELEASES,
            KeySchema=[{'AttributeName': 'releaseId', 'KeyType': 'HASH'}],
            AttributeDefinitions=[
                {'AttributeName': 'releaseId', 'AttributeType': 'S'},
            ],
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
        yield res.Table(RELEASES), res.Table(POINTERS)


def _config(target='https://sqs.fake/worker'):
    return {
        'name': NAME,
        'filename': 'demo_echo_agent.py',
        'description': 'Demo agent',
        'schema': {'type': 'object', 'properties': {}, 'required': []},
        'version': '1',
        'action': {'type': 'sqs', 'target': target},
    }


def _deployed(target='https://sqs.fake/worker', module=b'print("echo")\n'):
    return build_deployed_content(
        agent_name=NAME,
        description='Demo agent',
        categories=['built-in', 'worker', 'demo'],
        state='active',
        config=_config(target),
        module_filename='demo_echo_agent.py',
        module_body=module,
    )


def _seed(tables, deployed=None, record_id=RECORD_ID, run_id='run-1'):
    releases, pointers = tables
    return seed_release_and_pointer(
        releases_table=releases,
        pointers_table=pointers,
        environment=ENV,
        agent_name=NAME,
        record_id=record_id,
        deployed=deployed or _deployed(),
        run_id=run_id,
    )


def _pointer(tables, target, env=ENV, org=SEED_ORG_ID):
    return tables[1].get_item(
        Key={'orgId': org, 'agentTargetId_environment': f'{target}#{env}'},
    ).get('Item')


def _all_items(table):
    return table.scan().get('Items', [])


class TestSeedRunWritesReleaseAndPointerOnce:
    def test_the_scope_is_the_all_organisations_sentinel(self):
        assert SEED_ORG_ID == 'All Organizations'

    def test_a_seed_run_writes_one_release_under_the_sentinel_org(self, tables):
        _seed(tables)

        releases = _all_items(tables[0])
        assert len(releases) == 1
        release = releases[0]
        assert release['orgId'] == SEED_ORG_ID
        assert release['agentTargetId'] == RECORD_ID
        assert release['createdBy'] == 'seedConfig'

    def test_the_release_id_is_the_content_hash_of_its_constituents(self, tables):
        _seed(tables)

        release = _all_items(tables[0])[0]
        constituents = {
            k: release[k]
            for k in (
                'agentConfig', 'promptVersions', 'execSpecId',
                'execSpecVersion', 'modelConfigSnapshots', 'toolConfigs',
                'policySnapshot', 'evalEvidence', 'evidenceType',
            )
        }
        assert release['releaseId'] == compute_release_id(constituents)
        assert len(release['releaseId']) == 64

    def test_the_release_carries_evidence_type_seed_and_no_spec_or_eval_run(
        self, tables,
    ):
        _seed(tables)

        release = _all_items(tables[0])[0]
        assert SEED_EVIDENCE_TYPE == 'seed'
        assert release['evidenceType'] == 'seed'
        assert release['execSpecId'] == ''
        assert release['execSpecVersion'] == 0
        assert release['evalEvidence'] == {
            'evalRunId': '', 'evalSuiteId': '', 'evalSuiteVersion': 0,
        }

    def test_the_agent_config_snapshot_pins_the_deployed_content(self, tables):
        deployed = _deployed()
        _seed(tables, deployed)

        snapshot = _all_items(tables[0])[0]['agentConfig']
        assert snapshot['sourceId'] == RECORD_ID
        assert json.loads(snapshot['content'])['config']['action']['target'] == (
            'https://sqs.fake/worker'
        )
        import hashlib
        assert snapshot['digest'] == hashlib.sha256(
            snapshot['content'].encode('utf-8')
        ).hexdigest()

    def test_the_pointer_of_the_current_environment_is_written(self, tables):
        _seed(tables)

        release = _all_items(tables[0])[0]
        pointer = _pointer(tables, RECORD_ID)
        assert pointer['releaseId'] == release['releaseId']
        assert pointer['orgId'] == SEED_ORG_ID
        assert pointer['agentTargetId'] == RECORD_ID
        assert pointer['environment'] == ENV
        assert pointer['version'] == 1
        assert pointer['previousReleaseId'] is None
        assert pointer['promotedBy'] == 'system:seed-config'
        assert pointer['transitionType'] == 'PROMOTE'
        assert 'canary' not in pointer

    def test_the_agent_name_resolves_to_the_same_release(self, tables):
        # The Echo Demo workflow nodes name the agent by its friendly name.
        _seed(tables)

        release = _all_items(tables[0])[0]
        by_name = _pointer(tables, NAME)
        assert by_name['releaseId'] == release['releaseId']
        assert by_name['agentTargetId'] == NAME

    def test_only_the_current_environment_gets_a_pointer(self, tables):
        _seed(tables)

        assert _pointer(tables, RECORD_ID, env='STAGING') is None
        assert _pointer(tables, RECORD_ID, env='PROD') is None

    def test_no_other_organisation_scope_is_written(self, tables):
        _seed(tables)

        assert {p['orgId'] for p in _all_items(tables[1])} == {SEED_ORG_ID}
        assert {r['orgId'] for r in _all_items(tables[0])} == {SEED_ORG_ID}

    def test_without_a_registry_record_the_name_is_the_only_target(self, tables):
        _seed(tables, record_id=None)

        assert _pointer(tables, NAME) is not None
        assert len(_all_items(tables[1])) == 1
        assert _all_items(tables[0])[0]['agentTargetId'] == NAME


class TestASecondRunWithTheSameContentWritesNothing:
    def test_no_release_and_no_pointer_is_written_again(self, tables):
        first = _seed(tables, run_id='run-1')
        before_releases = _all_items(tables[0])
        before_pointers = sorted(
            _all_items(tables[1]), key=lambda p: p['agentTargetId'],
        )

        second = _seed(tables, run_id='run-2')

        assert _all_items(tables[0]) == before_releases
        assert sorted(
            _all_items(tables[1]), key=lambda p: p['agentTargetId'],
        ) == before_pointers
        assert second['releaseId'] == first['releaseId']
        assert second['releaseWritten'] is False
        assert second['pointersWritten'] == []

    def test_the_first_run_reports_what_it_wrote(self, tables):
        first = _seed(tables)

        assert first['releaseWritten'] is True
        assert sorted(first['pointersWritten']) == sorted([RECORD_ID, NAME])

    def test_the_pointer_version_does_not_move(self, tables):
        _seed(tables)
        _seed(tables)

        assert _pointer(tables, RECORD_ID)['version'] == 1


class TestChangedContentMovesThePointer:
    def test_a_new_release_is_written_next_to_the_old_one(self, tables):
        first = _seed(tables)
        second = _seed(tables, _deployed(target='https://sqs.fake/other'))

        assert second['releaseId'] != first['releaseId']
        assert second['releaseWritten'] is True
        ids = {r['releaseId'] for r in _all_items(tables[0])}
        assert ids == {first['releaseId'], second['releaseId']}

    def test_the_old_release_row_is_left_untouched(self, tables):
        first = _seed(tables)
        old = tables[0].get_item(Key={'releaseId': first['releaseId']})['Item']

        _seed(tables, _deployed(target='https://sqs.fake/other'))

        assert tables[0].get_item(
            Key={'releaseId': first['releaseId']},
        )['Item'] == old

    def test_the_pointer_moves_and_keeps_the_previous_release(self, tables):
        first = _seed(tables)
        second = _seed(tables, _deployed(target='https://sqs.fake/other'))

        for target in (RECORD_ID, NAME):
            pointer = _pointer(tables, target)
            assert pointer['releaseId'] == second['releaseId']
            assert pointer['previousReleaseId'] == first['releaseId']
            assert pointer['version'] == 2

    def test_a_changed_module_body_changes_the_release(self, tables):
        first = _seed(tables)
        second = _seed(tables, _deployed(module=b'print("echo v2")\n'))

        assert second['releaseId'] != first['releaseId']

    def test_reverting_to_old_content_moves_the_pointer_back(self, tables):
        first = _seed(tables)
        _seed(tables, _deployed(target='https://sqs.fake/other'))
        third = _seed(tables)

        assert third['releaseId'] == first['releaseId']
        assert third['releaseWritten'] is False
        assert _pointer(tables, RECORD_ID)['releaseId'] == first['releaseId']
        assert _pointer(tables, RECORD_ID)['version'] == 3


class TestFailuresAreReportedNotRaised:
    def test_a_denied_write_is_returned_as_an_error_not_raised(self, tables):
        class _Denied:
            def put_item(self, **_kw):
                raise ClientError(
                    {'Error': {'Code': 'AccessDeniedException', 'Message': 'x'}},
                    'PutItem',
                )

            def get_item(self, **_kw):
                return {}

        result = seed_release_and_pointer(
            releases_table=_Denied(),
            pointers_table=tables[1],
            environment=ENV,
            agent_name=NAME,
            record_id=RECORD_ID,
            deployed=_deployed(),
            run_id='run-1',
        )

        assert result['error'] == 'AccessDeniedException'
        assert _all_items(tables[1]) == []

    def test_an_unset_environment_skips_the_seed(self, tables):
        result = seed_release_and_pointer(
            releases_table=tables[0],
            pointers_table=tables[1],
            environment='',
            agent_name=NAME,
            record_id=RECORD_ID,
            deployed=_deployed(),
            run_id='run-1',
        )

        assert result['skipped'] is True
        assert _all_items(tables[0]) == []
        assert _all_items(tables[1]) == []


class TestReleaseHashParityWithTheTypeScriptHash:
    """``release-hash.ts`` and ``compute_release_id`` hash the same shape."""

    def test_every_shared_case_hashes_the_same(self):
        path = os.path.join(
            _REPO_ROOT, 'backend', 'src', 'lambda', 'utils',
            'release-hash-parity-cases.json',
        )
        with open(path, encoding='utf-8') as handle:
            fixture = json.load(handle)

        assert fixture['cases']
        for case in fixture['cases']:
            assert compute_release_id(case['constituents']) == case['releaseId'], (
                case['name']
            )

    def test_key_and_set_order_do_not_change_the_hash(self):
        a = {'b': [3, 1, 2], 'a': {'y': 1, 'x': 2}}
        b = {'a': {'x': 2, 'y': 1}, 'b': [2, 3, 1]}
        assert compute_release_id(a) == compute_release_id(b)
