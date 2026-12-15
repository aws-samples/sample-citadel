"""Tests for canonical recordId-keyed row seeding (CIT-272).

Verifies:
  - seedConfig writes one canonical row (agentId = recordId) with full config
    + projection fields + orgId 'All Organizations'.
  - seedConfig writes one thin pointer row (agentId = name) with
    _canonicalRecordId and no config.
  - Running twice produces exactly two rows per agent (idempotent upsert).
  - The module is written to its scoped key agents/{recordId}/{basename}, and
    the canonical row names that key and its SHA-256 (CIT-750); no flat
    agents/{basename} object is written.
  - Registry-unavailable fallback: legacy name-keyed full-config row.
"""

import sys
import os
import json
import hashlib
from datetime import datetime, timedelta, timezone
from unittest.mock import patch, MagicMock, call

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

os.environ.setdefault("AGENT_CONFIG_TABLE", "fake-agent-table")
os.environ.setdefault("WORKER_QUEUE_URL", "https://sqs.fake/worker")
os.environ.setdefault("FABRICATOR_QUEUE_URL", "https://sqs.fake/fabricator")
os.environ.setdefault("AUTHORITY_UNITS_TABLE", "fake-authority-units-table")
os.environ.setdefault(
    "CONSTITUTIONAL_LAYERS_TABLE", "fake-constitutional-layers-table"
)
os.environ.setdefault("AGENT_BUCKET_NAME", "fake-agent-bucket")

from index import (  # noqa: E402
    handler,
    ALL_ORGS,
    SEEDER_PROJECTION_VERSION,
    DEMO_ECHO_AGENT_ID,
    DEMO_ECHO_MODULE_FILENAME,
    FABRICATOR_AGENT_ID,
    _write_canonical_and_pointer,
    _put_scoped_module,
    _format_created_at,
)

REGISTRY_ID = "fake-registry-id"
ECHO_RECORD_ID = "mjaKkVyqoFGN"
FABRICATOR_RECORD_ID = "6WsQHauFdu4h"


# ---------------------------------------------------------------------------
# Stateful fake DynamoDB table
# ---------------------------------------------------------------------------
class FakeTable:
    """In-memory DynamoDB Table fake — supports put_item and get_item."""

    def __init__(self):
        self.items: dict[str, dict] = {}

    def put_item(self, *, Item):
        key = Item.get('agentId') or Item.get('unitId') or Item.get('layerId')
        self.items[key] = dict(Item)

    def get_item(self, *, Key, **_kwargs):
        key = list(Key.values())[0]
        item = self.items.get(key)
        return {'Item': item} if item else {}


# ---------------------------------------------------------------------------
# _write_canonical_and_pointer unit tests
# ---------------------------------------------------------------------------
class TestWriteCanonicalAndPointer:
    def test_writes_canonical_and_pointer(self):
        table = FakeTable()
        record_info = {
            'recordId': ECHO_RECORD_ID,
            'status': 'APPROVED',
            'createdAt': '2026-09-26T08:12:25.545Z',
        }
        config = {
            'name': 'demo-echo-agent',
            'filename': 'demo_echo_agent.py',
            'description': 'Demo agent',
            'schema': {},
            'version': '1',
            'action': {'type': 'sqs', 'target': 'https://sqs/q'},
        }
        _write_canonical_and_pointer(
            table, 'demo-echo-agent', record_info, config,
            description='Demo agent',
            categories=['built-in', 'worker', 'demo'],
        )
        canonical = table.items[ECHO_RECORD_ID]
        assert canonical['agentId'] == ECHO_RECORD_ID
        assert canonical['name'] == 'demo-echo-agent'
        assert canonical['config']['filename'] == 'demo_echo_agent.py'
        assert canonical['citadelKind'] == 'agent'
        assert canonical['projectionVersion'] == SEEDER_PROJECTION_VERSION
        assert canonical['orgId'] == ALL_ORGS
        assert canonical['createdBy'] == 'seedConfig'
        assert canonical['registryStatus'] == 'APPROVED'
        assert canonical['registryRecordId'] == ECHO_RECORD_ID
        assert 'projectedAt' in canonical

        pointer = table.items['demo-echo-agent']
        assert pointer['_canonicalRecordId'] == ECHO_RECORD_ID
        assert pointer['orgId'] == ALL_ORGS
        assert pointer['registryStatus'] == 'APPROVED'
        assert 'config' not in pointer

    def test_idempotent_double_write(self):
        """Running twice yields exactly one canonical + one pointer."""
        table = FakeTable()
        record_info = {
            'recordId': ECHO_RECORD_ID,
            'status': 'APPROVED',
            'createdAt': '2026-01-01T00:00:00Z',
        }
        config = {'name': 'echo', 'filename': 'echo.py', 'description': 'x',
                  'schema': {}, 'version': '1', 'action': {}}

        for _ in range(2):
            _write_canonical_and_pointer(
                table, 'demo-echo-agent', record_info, config,
                description='x', categories=['a'],
            )

        assert len(table.items) == 2
        assert ECHO_RECORD_ID in table.items
        assert 'demo-echo-agent' in table.items
        # Config intact on second run
        assert table.items[ECHO_RECORD_ID]['config']['filename'] == 'echo.py'

    def test_fallback_when_no_registry(self):
        """When record_info is None, writes a legacy name-keyed full-config row."""
        table = FakeTable()
        config = {'name': 'test', 'filename': 'test.py'}
        _write_canonical_and_pointer(
            table, 'test-agent', None, config,
            description='test', categories=[],
        )
        assert len(table.items) == 1
        item = table.items['test-agent']
        assert item['config']['filename'] == 'test.py'
        assert item['orgId'] == ALL_ORGS


# ---------------------------------------------------------------------------
# createdAt on the canonical row (CIT-742)
# ---------------------------------------------------------------------------
class TestFormatCreatedAt:
    """One formatter for every createdAt the seeder writes: the form of the
    other rows in the table, ``YYYY-MM-DDTHH:MM:SS.mmmZ``. The release gate
    compares these strings lexicographically, so a second form would sort
    wrongly against the cutoff."""

    def test_utc_datetime_is_written_with_milliseconds_and_z(self):
        value = datetime(2026, 9, 30, 10, 55, 19, 870655, tzinfo=timezone.utc)
        assert _format_created_at(value) == '2026-09-30T10:55:19.870Z'

    def test_microseconds_are_truncated_not_rounded(self):
        value = datetime(2026, 9, 30, 10, 55, 19, 999999, tzinfo=timezone.utc)
        assert _format_created_at(value) == '2026-09-30T10:55:19.999Z'

    def test_an_offset_datetime_is_converted_to_utc(self):
        tz = timezone(timedelta(hours=2))
        value = datetime(2026, 9, 30, 10, 0, 0, 5000, tzinfo=tz)
        assert _format_created_at(value) == '2026-09-30T08:00:00.005Z'

    def test_a_naive_datetime_is_taken_as_utc(self):
        assert _format_created_at(datetime(2026, 9, 30, 1, 2, 3)) == (
            '2026-09-30T01:02:03.000Z'
        )

    def test_a_registry_iso_string_with_offset_is_rewritten(self):
        # The form `aws agent-registry-control get-registry-record` prints.
        assert _format_created_at('2026-09-30T10:55:19.870655+00:00') == (
            '2026-09-30T10:55:19.870Z'
        )

    def test_a_string_already_in_the_row_form_is_unchanged(self):
        assert _format_created_at('2026-09-26T08:12:25.545Z') == (
            '2026-09-26T08:12:25.545Z'
        )

    def test_a_second_precision_string_gets_milliseconds(self):
        assert _format_created_at('2026-01-01T00:00:00Z') == (
            '2026-01-01T00:00:00.000Z'
        )

    def test_none_and_empty_values_give_none(self):
        assert _format_created_at(None) is None
        assert _format_created_at('') is None
        assert _format_created_at('   ') is None

    def test_a_string_that_is_not_a_timestamp_gives_none(self):
        assert _format_created_at('yesterday') is None
        assert _format_created_at('2026-13-45T00:00:00Z') is None

    def test_a_value_of_another_type_gives_none(self):
        assert _format_created_at(1790000000) is None
        assert _format_created_at(object()) is None
        assert _format_created_at(MagicMock()) is None

    def test_formatted_values_sort_in_time_order_as_strings(self):
        earlier = _format_created_at('2026-06-14T11:16:00Z')
        later = _format_created_at(
            datetime(2026, 6, 14, 11, 16, 0, 565000, tzinfo=timezone.utc)
        )
        assert earlier < later


class TestCanonicalRowCreatedAt:
    _CONFIG = {'name': 'echo', 'filename': 'echo.py', 'description': 'x',
               'schema': {}, 'version': '1', 'action': {}}

    def _write(self, table, created_at, rid=ECHO_RECORD_ID):
        _write_canonical_and_pointer(
            table, 'demo-echo-agent',
            {'recordId': rid, 'status': 'APPROVED', 'createdAt': created_at},
            self._CONFIG, description='x', categories=['a'],
        )

    def test_a_datetime_from_the_registry_is_stamped_in_the_row_form(self):
        table = FakeTable()
        self._write(table, datetime(2026, 9, 26, 8, 12, 25, 545280,
                                    tzinfo=timezone.utc))
        assert table.items[ECHO_RECORD_ID]['createdAt'] == (
            '2026-09-26T08:12:25.545Z'
        )

    def test_the_pointer_row_carries_no_createdAt(self):
        table = FakeTable()
        self._write(table, '2026-09-26T08:12:25.545Z')
        assert 'createdAt' not in table.items['demo-echo-agent']

    def test_a_second_run_without_a_registry_createdAt_keeps_the_first_value(self):
        table = FakeTable()
        self._write(table, '2026-09-26T08:12:25.545Z')
        self._write(table, None)
        assert table.items[ECHO_RECORD_ID]['createdAt'] == (
            '2026-09-26T08:12:25.545Z'
        )

    def test_a_value_set_by_hand_survives_a_run_with_no_registry_createdAt(self):
        table = FakeTable()
        table.items[ECHO_RECORD_ID] = {
            'agentId': ECHO_RECORD_ID,
            'config': {'filename': 'old.py'},
            'createdAt': '2026-09-26T08:12:25.545Z',
        }
        self._write(table, None)
        row = table.items[ECHO_RECORD_ID]
        assert row['createdAt'] == '2026-09-26T08:12:25.545Z'
        # The rest of the row is still refreshed.
        assert row['config']['filename'] == 'echo.py'

    def test_an_unparseable_registry_value_keeps_the_existing_value(self):
        table = FakeTable()
        table.items[ECHO_RECORD_ID] = {
            'agentId': ECHO_RECORD_ID,
            'createdAt': '2026-09-26T08:12:25.545Z',
        }
        self._write(table, 'not a time')
        assert table.items[ECHO_RECORD_ID]['createdAt'] == (
            '2026-09-26T08:12:25.545Z'
        )

    def test_a_registry_createdAt_is_stamped_over_a_row_that_has_none(self):
        table = FakeTable()
        table.items[ECHO_RECORD_ID] = {'agentId': ECHO_RECORD_ID}
        self._write(table, '2026-09-26T08:12:25.545Z')
        assert table.items[ECHO_RECORD_ID]['createdAt'] == (
            '2026-09-26T08:12:25.545Z'
        )

    def test_a_registry_createdAt_wins_over_a_different_existing_value(self):
        """The registry holds the creation time; a re-seed corrects a wrong
        value instead of keeping it."""
        table = FakeTable()
        table.items[ECHO_RECORD_ID] = {
            'agentId': ECHO_RECORD_ID,
            'createdAt': '2026-11-27T11:25:00.474Z',
        }
        self._write(table, '2026-09-26T08:12:25.545Z')
        assert table.items[ECHO_RECORD_ID]['createdAt'] == (
            '2026-09-26T08:12:25.545Z'
        )

    def test_no_createdAt_anywhere_leaves_the_attribute_absent(self):
        table = FakeTable()
        self._write(table, None)
        assert 'createdAt' not in table.items[ECHO_RECORD_ID]

    def test_an_empty_existing_createdAt_is_not_carried_forward(self):
        table = FakeTable()
        table.items[ECHO_RECORD_ID] = {'agentId': ECHO_RECORD_ID,
                                       'createdAt': ''}
        self._write(table, None)
        assert 'createdAt' not in table.items[ECHO_RECORD_ID]

    def test_the_table_is_not_read_when_the_registry_gave_a_createdAt(self):
        table = MagicMock()
        self._write(table, '2026-09-26T08:12:25.545Z')
        table.get_item.assert_not_called()

    def test_a_failed_read_still_writes_the_row(self):
        from botocore.exceptions import ClientError
        table = MagicMock()
        table.get_item.side_effect = ClientError(
            {'Error': {'Code': 'AccessDeniedException'}}, 'GetItem'
        )
        self._write(table, None)
        canonical = table.put_item.call_args_list[0].kwargs['Item']
        assert canonical['agentId'] == ECHO_RECORD_ID
        assert 'createdAt' not in canonical
        assert table.put_item.call_count == 2  # canonical + pointer

    def test_the_read_asks_for_the_canonical_key_only(self):
        table = FakeTable()
        table.get_item = MagicMock(return_value={})
        self._write(table, None)
        assert table.get_item.call_args.kwargs['Key'] == {
            'agentId': ECHO_RECORD_ID
        }

    def test_the_registry_unavailable_fallback_row_is_unchanged(self):
        table = MagicMock()
        _write_canonical_and_pointer(
            table, 'test-agent', None, {'name': 'test'},
            description='t', categories=[],
        )
        table.get_item.assert_not_called()
        assert table.put_item.call_count == 1


# ---------------------------------------------------------------------------
# Code binding (CIT-750): the seeded row names its code key and digest
# ---------------------------------------------------------------------------
_SEED_DIR = os.path.join(os.path.dirname(__file__), "..")


def _module_bytes(filename):
    with open(os.path.join(_SEED_DIR, filename), "rb") as fh:
        return fh.read()


def _module_sha(filename):
    return hashlib.sha256(_module_bytes(filename)).hexdigest()


class TestPutScopedModule:
    def test_writes_the_module_bytes_to_the_scoped_key(self):
        s3 = MagicMock()
        _put_scoped_module(s3, 'bucket', 'demo_echo_agent.py', 'recId', b'body')
        s3.put_object.assert_called_once_with(
            Bucket='bucket', Key='agents/recId/demo_echo_agent.py', Body=b'body',
        )

    def test_never_reads_or_writes_the_flat_key(self):
        s3 = MagicMock()
        _put_scoped_module(s3, 'bucket', 'sub/demo_echo_agent.py', 'recId', b'body')
        keys = [c.kwargs['Key'] for c in s3.put_object.call_args_list]
        assert keys == ['agents/recId/demo_echo_agent.py']
        s3.copy_object.assert_not_called()
        s3.get_object.assert_not_called()


class TestCanonicalRowCodeBinding:
    CONFIG = {'name': 'demo-echo-agent', 'filename': 'demo_echo_agent.py'}

    def test_canonical_row_names_its_scoped_key_and_digest(self):
        table = FakeTable()
        _write_canonical_and_pointer(
            table, 'demo-echo-agent',
            {'recordId': ECHO_RECORD_ID, 'status': 'APPROVED'}, self.CONFIG,
            description='d', categories=['a'], module_filename='demo_echo_agent.py',
        )
        canonical = table.items[ECHO_RECORD_ID]
        assert canonical['codeKey'] == f'agents/{ECHO_RECORD_ID}/demo_echo_agent.py'
        assert canonical['codeSha256'] == _module_sha('demo_echo_agent.py')
        assert 'codeKey' not in table.items['demo-echo-agent']

    def test_a_row_without_a_module_carries_no_binding(self):
        table = FakeTable()
        _write_canonical_and_pointer(
            table, 'fabricator', {'recordId': FABRICATOR_RECORD_ID},
            {'name': 'fabricator'}, description='d', categories=['a'],
        )
        canonical = table.items[FABRICATOR_RECORD_ID]
        assert 'codeKey' not in canonical and 'codeSha256' not in canonical

    def test_registry_less_row_binds_to_the_agent_name(self):
        table = FakeTable()
        _write_canonical_and_pointer(
            table, 'demo-echo-agent', None, self.CONFIG,
            description='d', categories=['a'], module_filename='demo_echo_agent.py',
        )
        row = table.items['demo-echo-agent']
        assert row['codeKey'] == 'agents/demo-echo-agent/demo_echo_agent.py'
        assert row['codeSha256'] == _module_sha('demo_echo_agent.py')


# ---------------------------------------------------------------------------
# Full handler integration — canonical rows written end-to-end
# ---------------------------------------------------------------------------
def _make_registry_client(echo_rid=ECHO_RECORD_ID, fab_rid=FABRICATOR_RECORD_ID):
    client = MagicMock(name="agent-registry-control-mock")
    # Map agent name → recordId for deterministic assignment
    rid_map = {
        'fabricator': fab_rid,
        'demo-echo-agent': echo_rid,
        'smoke-idempotency-agent': 'obEoj56JCATf',
    }

    def _create(**kwargs):
        name = kwargs.get('name', '')
        rid = rid_map.get(name, f'rec-{name}')
        return {
            'recordId': rid,
            'status': 'DRAFT',
            'createdAt': '2026-09-26T00:00:00Z',
        }

    client.create_registry_record.side_effect = _create
    client.submit_registry_record_for_approval.return_value = {
        'status': 'APPROVED'
    }
    return client


def _cfn_event():
    return {
        "RequestType": "Create",
        "ResponseURL": "https://cfn-response.example.com/callback",
        "StackId": "arn:aws:cloudformation:us-east-1:123456789012:stack/s",
        "RequestId": "req-1",
        "LogicalResourceId": "SeedAgentConfigResource",
    }


def _ctx():
    return type("Ctx", (), {"log_stream_name": "stream"})()


class TestHandlerCanonicalRows:
    """End-to-end: handler writes canonical + pointer rows for seeded agents."""

    def _run_handler(self, registry_client, existing_records=None,
                     smoke=False, table=None, list_client=None):
        """``table`` pre-loads the DynamoDB fake; ``list_client`` makes the
        run call the real ``list_agent_records`` against that boto3 stand-in
        instead of the ``list_mock`` below."""
        existing_records = existing_records or []
        created = {}
        approved = set()
        self.s3_clients = []

        # Capture the original side_effect before wrapping
        orig_se = registry_client.create_registry_record.side_effect

        def _create_se(**kwargs):
            result = orig_se(**kwargs)
            name = kwargs.get('name', '')
            created[name] = {
                'recordId': result.get('recordId'),
                'name': name,
                'status': result.get('status', 'DRAFT'),
                'createdAt': result.get('createdAt'),
            }
            return result

        registry_client.create_registry_record.side_effect = _create_se

        def _submit_se(**kwargs):
            rid = kwargs.get('recordId', '')
            for name, rec in created.items():
                if rec['recordId'] == rid:
                    approved.add(name)
                    rec['status'] = 'APPROVED'
            return {'status': 'APPROVED'}

        registry_client.submit_registry_record_for_approval.side_effect = _submit_se

        def _list_se(rid):
            result = list(existing_records)
            for name, rec in created.items():
                if not any(r.get('name') == name for r in result):
                    result.append(dict(rec))
            return result

        list_mock = MagicMock(side_effect=_list_se)

        def _client_factory(service_name, *args, **kwargs):
            if service_name == 'agent-registry-control':
                return registry_client
            mock = MagicMock(name=f'{service_name}-mock')
            # S3 mock: head_object raises 404 (scoped key doesn't exist)
            if service_name == 's3':
                from botocore.exceptions import ClientError
                mock.head_object.side_effect = ClientError(
                    {'Error': {'Code': '404'}}, 'HeadObject'
                )
                self.s3_clients.append(mock)
            return mock

        if table is None:
            table = FakeTable()
        mock_dynamodb = MagicMock()
        mock_dynamodb.Table.return_value = table

        if list_client is not None:
            list_patch = patch(
                'catalog.registry_client._get_client',
                return_value=list_client,
            )
        else:
            list_patch = patch(
                'catalog.registry_client.list_agent_records', list_mock,
            )

        env = dict(os.environ)
        env['REGISTRY_ID'] = REGISTRY_ID
        env['REGISTRY_ENABLED'] = 'true'
        if smoke:
            env['SMOKE_FIXTURES_ENABLED'] = 'true'
        else:
            env.pop('SMOKE_FIXTURES_ENABLED', None)

        with patch.dict(os.environ, env, clear=True), \
             patch('index.boto3') as mock_boto3, \
             patch('index._SETTLE_SLEEP', 0), \
             patch('index.SMOKE_FIXTURES_ENABLED', smoke), \
             list_patch, \
             patch('cfnresponse.send') as mock_send:
            mock_boto3.resource.return_value = mock_dynamodb
            mock_boto3.client.side_effect = _client_factory
            handler(_cfn_event(), _ctx())

        return table, mock_send

    def test_echo_canonical_and_pointer_exist(self):
        client = _make_registry_client()
        table, send = self._run_handler(client)
        assert send.call_args[0][2] == 'SUCCESS'

        canonical = table.items.get(ECHO_RECORD_ID)
        assert canonical is not None, f"Missing canonical row {ECHO_RECORD_ID}"
        assert canonical['config']['filename'] == 'demo_echo_agent.py'
        assert canonical['citadelKind'] == 'agent'
        assert canonical['projectionVersion'] == SEEDER_PROJECTION_VERSION
        assert canonical['orgId'] == ALL_ORGS
        assert canonical['createdBy'] == 'seedConfig'

        pointer = table.items.get(DEMO_ECHO_AGENT_ID)
        assert pointer is not None
        assert pointer['_canonicalRecordId'] == ECHO_RECORD_ID
        assert 'config' not in pointer
        assert pointer['orgId'] == ALL_ORGS

    def _uploads(self):
        """Every (key, body) the run put into S3, across all S3 clients."""
        return {
            c.kwargs['Key']: c.kwargs['Body']
            for client in self.s3_clients
            for c in client.put_object.call_args_list
        }

    def test_seeded_modules_are_bound_to_their_scoped_objects(self):
        """Each seeded canonical row names the key and digest of the object
        the seeder wrote for it (CIT-750)."""
        client = _make_registry_client()
        table, _ = self._run_handler(client, smoke=True)
        uploads = self._uploads()

        for name, filename in (
            ('demo-echo-agent', 'demo_echo_agent.py'),
            ('demo-router-agent', 'demo_router_agent.py'),
            ('smoke-idempotency-agent', 'smoke_idempotency_agent.py'),
        ):
            pointer = table.items[name]
            canonical = table.items[pointer['_canonicalRecordId']]
            key = f"agents/{pointer['_canonicalRecordId']}/{filename}"
            assert canonical['codeKey'] == key
            assert canonical['codeSha256'] == _module_sha(filename)
            # The object the worker will read has exactly the digest's bytes.
            assert hashlib.sha256(uploads[key]).hexdigest() == canonical['codeSha256']

    def test_the_fabricator_row_has_no_code_binding(self):
        table, _ = self._run_handler(_make_registry_client())
        canonical = table.items[FABRICATOR_RECORD_ID]
        assert 'codeKey' not in canonical and 'codeSha256' not in canonical

    def test_no_flat_agent_object_is_written(self):
        """Nothing reads agents/{basename} any more, so none is written."""
        self._run_handler(_make_registry_client(), smoke=True)
        flat = [
            k for k in self._uploads()
            if k.startswith('agents/') and k.count('/') == 1
        ]
        assert flat == []

    def test_a_changed_module_is_rewritten_even_if_the_scoped_key_exists(self):
        """The scoped object is written on every run, so a stale object from
        an earlier deploy cannot fail the digest of the new module."""
        client = _make_registry_client()
        self._run_handler(client)
        assert f'agents/{ECHO_RECORD_ID}/demo_echo_agent.py' in self._uploads()
        for s3_client in self.s3_clients:
            s3_client.head_object.assert_not_called()
            s3_client.copy_object.assert_not_called()

    def test_fabricator_canonical_and_pointer_exist(self):
        client = _make_registry_client()
        table, _ = self._run_handler(client)

        canonical = table.items.get(FABRICATOR_RECORD_ID)
        assert canonical is not None
        assert canonical['name'] == 'fabricator'
        assert canonical['citadelKind'] == 'agent'
        assert canonical['orgId'] == ALL_ORGS

        pointer = table.items.get('fabricator')
        assert pointer is not None
        assert pointer['_canonicalRecordId'] == FABRICATOR_RECORD_ID
        assert 'config' not in pointer

    def test_idempotent_two_runs_same_rows(self):
        """Running handler twice → same two rows per agent, config intact."""
        client = _make_registry_client()
        # First run
        table1, _ = self._run_handler(client)
        echo1 = table1.items[ECHO_RECORD_ID]

        # Second run with existing records
        existing = [
            {'recordId': FABRICATOR_RECORD_ID, 'name': 'fabricator',
             'status': 'APPROVED'},
            {'recordId': ECHO_RECORD_ID, 'name': 'demo-echo-agent',
             'status': 'APPROVED'},
        ]
        client2 = _make_registry_client()
        table2, _ = self._run_handler(client2, existing_records=existing)

        # Same canonical row, config preserved
        echo2 = table2.items[ECHO_RECORD_ID]
        assert echo2['config']['filename'] == echo1['config']['filename']
        # Pointer exists
        assert 'demo-echo-agent' in table2.items
        assert table2.items['demo-echo-agent']['_canonicalRecordId'] == ECHO_RECORD_ID

    # -- createdAt (CIT-742) ------------------------------------------------
    _CREATED = {
        'fabricator': datetime(2026, 9, 30, 10, 55, 19, 870655,
                               tzinfo=timezone.utc),
        'demo-echo-agent': datetime(2026, 9, 26, 8, 12, 25, 545280,
                                    tzinfo=timezone.utc),
    }

    def _list_client(self, with_created_at=True):
        """boto3 stand-in for ListRegistryRecords: APPROVED records for the
        seeded system agents, createdAt as a datetime like real boto3."""
        ids = {'fabricator': FABRICATOR_RECORD_ID,
               'demo-echo-agent': ECHO_RECORD_ID}
        summaries = []
        for name, rid in ids.items():
            summary = {'recordId': rid, 'displayName': name,
                       'status': 'APPROVED', 'updatedAt': datetime(
                           2026, 11, 19, tzinfo=timezone.utc)}
            if with_created_at:
                summary['createdAt'] = self._CREATED[name]
            summaries.append(summary)
        client = MagicMock(name='list-registry-client')
        client.list_registry_records.return_value = {
            'registryRecords': summaries,
        }
        return client

    def test_rows_without_createdAt_get_the_registry_creation_time(self):
        """The dev defect: a seeded row had no createdAt because the list
        call dropped it. The record's own creation time is stamped now."""
        table = FakeTable()
        table.items[FABRICATOR_RECORD_ID] = {'agentId': FABRICATOR_RECORD_ID}
        table.items[ECHO_RECORD_ID] = {'agentId': ECHO_RECORD_ID}
        table, send = self._run_handler(
            _make_registry_client(), table=table,
            list_client=self._list_client(),
        )
        assert send.call_args[0][2] == 'SUCCESS'
        assert table.items[FABRICATOR_RECORD_ID]['createdAt'] == (
            '2026-09-30T10:55:19.870Z'
        )
        assert table.items[ECHO_RECORD_ID]['createdAt'] == (
            '2026-09-26T08:12:25.545Z'
        )

    def test_a_later_run_whose_list_has_no_createdAt_keeps_the_value(self):
        table = FakeTable()
        table.items[FABRICATOR_RECORD_ID] = {
            'agentId': FABRICATOR_RECORD_ID,
            'createdAt': '2026-09-30T10:55:19.870Z',
        }
        table.items[ECHO_RECORD_ID] = {
            'agentId': ECHO_RECORD_ID,
            'createdAt': '2026-09-26T08:12:25.545Z',
        }
        table, send = self._run_handler(
            _make_registry_client(), table=table,
            list_client=self._list_client(with_created_at=False),
        )
        assert send.call_args[0][2] == 'SUCCESS'
        assert table.items[FABRICATOR_RECORD_ID]['createdAt'] == (
            '2026-09-30T10:55:19.870Z'
        )
        assert table.items[ECHO_RECORD_ID]['createdAt'] == (
            '2026-09-26T08:12:25.545Z'
        )

    def test_a_record_created_by_this_run_is_stamped_in_the_row_form(self):
        """The real create call returns only ``recordArn`` and ``status``
        (no ``recordId``, no ``createdAt``), so a record created by this run
        is settled through the list call. The list summary carries the
        creation time as a ``datetime``; it must reach the row as the
        row-form string."""
        created_names = set()
        client = MagicMock(name='agent-registry-control-mock')

        def _create(**kwargs):
            created_names.add(kwargs.get('name'))
            return {
                'recordArn': 'arn:aws:bedrock-agentcore:us-east-1:'
                             '123456789012:registry/r/record/new',
                'status': 'CREATING',
            }

        client.create_registry_record.side_effect = _create
        client.submit_registry_record_for_approval.return_value = {
            'status': 'APPROVED'
        }

        ids = {'fabricator': FABRICATOR_RECORD_ID,
               'demo-echo-agent': ECHO_RECORD_ID}

        def _list(**kwargs):
            # Before the create call the registry holds no record; after it,
            # the settled record is listed with its creation time.
            return {'registryRecords': [
                {'recordId': ids[name], 'displayName': name,
                 'status': 'APPROVED', 'createdAt': self._CREATED[name],
                 'updatedAt': datetime(2026, 11, 19, tzinfo=timezone.utc)}
                for name in ids if name in created_names
            ]}

        list_client = MagicMock(name='list-registry-client')
        list_client.list_registry_records.side_effect = _list

        table, send = self._run_handler(client, list_client=list_client)
        assert send.call_args[0][2] == 'SUCCESS'
        assert 'demo-echo-agent' in created_names
        assert table.items[ECHO_RECORD_ID]['createdAt'] == (
            '2026-09-26T08:12:25.545Z'
        )

    def test_orgId_all_organizations_in_descriptor(self):
        """Registry descriptor carries orgId='All Organizations', not ''."""
        client = _make_registry_client()
        self._run_handler(client)
        # Check the create call metadata
        for c in client.create_registry_record.call_args_list:
            data = json.loads(c.kwargs['descriptors']['custom']['data'])
            assert data['orgId'] == ALL_ORGS, (
                f"Expected orgId='{ALL_ORGS}', got '{data['orgId']}'"
            )
