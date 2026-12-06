"""Tests for agent-code key resolution in load_file_from_s3_into_tmp.

Legacy records (no ``codeSha256`` / ``codeKey``) keep the scoped-then-flat
fallback, and every flat read logs a WARNING and emits ``LegacyAgentKeyFallback``:
- Scoped key hit: downloads from agents/{record_id}/{basename} directly.
- Scoped key miss + legacy hit: falls back to agents/{basename}.
- Both keys miss: raises ClientError (clear error).
- No record_id: uses legacy key directly without trying scoped key.

Bound records (CIT-625: the fabricator stamped ``codeSha256`` / ``codeKey``)
read the record's own key only:
- no flat read on a missing object, a foreign ``codeKey`` is refused,
- the digest is verified and a mismatch removes the file.
"""
from __future__ import annotations

import hashlib
import json
import os
import sys
from unittest.mock import MagicMock, patch, call

import pytest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
os.environ.setdefault("AGENT_CONFIG_TABLE", "test-table")
os.environ.setdefault("AGENT_BUCKET_NAME", "test-bucket")
os.environ.setdefault("COMPLETION_BUS_NAME", "citadel-agents-test")


def _fresh_index():
    sys.modules.pop("index", None)
    import index
    return index


def _make_client_error(code="NoSuchKey"):
    from botocore.exceptions import ClientError
    return ClientError(
        {"Error": {"Code": code, "Message": "Not Found"}},
        "HeadObject",
    )


def _json_lines(out: str) -> list[dict]:
    lines = []
    for raw in out.splitlines():
        try:
            lines.append(json.loads(raw))
        except ValueError:
            continue
    return lines


def _fallback_log(out: str) -> dict:
    found = [l for l in _json_lines(out) if l.get("action") == "legacy_code_key"]
    assert len(found) == 1, found
    return found[0]


def _fallback_metrics(out: str) -> list[dict]:
    return [l for l in _json_lines(out) if "LegacyAgentKeyFallback" in l]


@pytest.fixture(autouse=True)
def _remove_invocation_dir():
    """Each load writes into a per-invocation directory; do not leak it."""
    yield
    idx = sys.modules.get('index')
    if idx is not None and hasattr(idx, '_end_invocation_dir'):
        idx._end_invocation_dir()


class TestS3LegacyKeyFallback:
    """PR-396 regression fix: scoped key -> legacy fallback -> clear error."""

    def test_scoped_key_hit(self):
        """When the scoped key exists, download succeeds on first try."""
        index = _fresh_index()
        mock_s3 = MagicMock()
        with patch("index.boto3") as mock_boto3:
            mock_boto3.client.return_value = mock_s3
            index.load_file_from_s3_into_tmp(
                "bucket", "agent.py", record_id="rec-42"
            )
        mock_s3.download_file.assert_called_once_with(
            "bucket", "agents/rec-42/agent.py", index.loaded_module_path()
        )

    def test_scoped_key_miss_legacy_hit(self, capsys):
        """When scoped key 404s, falls back to legacy key with INFO log."""
        index = _fresh_index()
        mock_s3 = MagicMock()

        def side_effect(bucket, key, path):
            if key == "agents/rec-42/agent.py":
                raise _make_client_error("404")
            # Legacy key succeeds (no exception)

        mock_s3.download_file.side_effect = side_effect

        with patch("index.boto3") as mock_boto3:
            mock_boto3.client.return_value = mock_s3
            index.load_file_from_s3_into_tmp(
                "bucket", "agent.py", record_id="rec-42"
            )

        assert mock_s3.download_file.call_count == 2
        mock_s3.download_file.assert_any_call(
            "bucket", "agents/rec-42/agent.py", index.loaded_module_path()
        )
        mock_s3.download_file.assert_any_call(
            "bucket", "agents/agent.py", index.loaded_module_path()
        )

        # Verify the structured WARNING log for legacy_code_key
        log_line = _fallback_log(capsys.readouterr().out)
        assert log_line["level"] == "WARNING"
        assert log_line["scoped_key"] == "agents/rec-42/agent.py"
        assert log_line["legacy_key"] == "agents/agent.py"
        assert log_line["metric"] == "LegacyAgentKeyFallback"

    def test_flat_read_emits_the_legacy_metric(self, capsys):
        """A legacy record that reads the flat key counts toward the migration metric."""
        index = _fresh_index()
        mock_s3 = MagicMock()

        def side_effect(bucket, key, path):
            if key == "agents/rec-42/agent.py":
                raise _make_client_error("404")

        mock_s3.download_file.side_effect = side_effect

        with patch("index.boto3") as mock_boto3:
            mock_boto3.client.return_value = mock_s3
            index.load_file_from_s3_into_tmp("bucket", "agent.py", record_id="rec-42")

        emitted = _fallback_metrics(capsys.readouterr().out)
        assert len(emitted) == 1
        assert emitted[0]["_aws"]["CloudWatchMetrics"][0]["Metrics"] == [
            {"Name": "LegacyAgentKeyFallback", "Unit": "Count"},
        ]
        assert emitted[0]["Site"] == "load_file_from_s3_into_tmp"

    def test_scoped_hit_emits_no_legacy_metric(self, capsys):
        """A scoped read is not a fallback: no warning, no metric."""
        index = _fresh_index()
        mock_s3 = MagicMock()

        with patch("index.boto3") as mock_boto3:
            mock_boto3.client.return_value = mock_s3
            index.load_file_from_s3_into_tmp("bucket", "agent.py", record_id="rec-42")

        out = capsys.readouterr().out
        assert _fallback_metrics(out) == []
        assert "legacy_code_key" not in out

    def test_scoped_key_miss_nosuchkey_legacy_hit(self, capsys):
        """NoSuchKey error code also triggers fallback."""
        index = _fresh_index()
        mock_s3 = MagicMock()

        def side_effect(bucket, key, path):
            if key == "agents/rec-42/agent.py":
                raise _make_client_error("NoSuchKey")

        mock_s3.download_file.side_effect = side_effect

        with patch("index.boto3") as mock_boto3:
            mock_boto3.client.return_value = mock_s3
            index.load_file_from_s3_into_tmp(
                "bucket", "agent.py", record_id="rec-42"
            )

        assert mock_s3.download_file.call_count == 2

    def test_both_keys_miss_raises(self):
        """When both scoped and legacy keys 404, raises ClientError."""
        from botocore.exceptions import ClientError
        index = _fresh_index()
        mock_s3 = MagicMock()
        mock_s3.download_file.side_effect = _make_client_error("404")

        with patch("index.boto3") as mock_boto3:
            mock_boto3.client.return_value = mock_s3
            with pytest.raises(ClientError):
                index.load_file_from_s3_into_tmp(
                    "bucket", "agent.py", record_id="rec-42"
                )

        # First call is scoped key, second is legacy key (which also 404s)
        assert mock_s3.download_file.call_count == 2

    def test_no_record_id_uses_legacy_directly(self, capsys):
        """When record_id is None, uses legacy key without trying scoped."""
        index = _fresh_index()
        mock_s3 = MagicMock()
        with patch("index.boto3") as mock_boto3:
            mock_boto3.client.return_value = mock_s3
            index.load_file_from_s3_into_tmp("bucket", "agent.py")
        mock_s3.download_file.assert_called_once_with(
            "bucket", "agents/agent.py", index.loaded_module_path()
        )
        assert len(_fallback_metrics(capsys.readouterr().out)) == 1

    def test_empty_string_record_id_uses_legacy_directly(self):
        """When record_id is empty string, uses legacy key directly."""
        index = _fresh_index()
        mock_s3 = MagicMock()
        with patch("index.boto3") as mock_boto3:
            mock_boto3.client.return_value = mock_s3
            index.load_file_from_s3_into_tmp(
                "bucket", "agent.py", record_id=""
            )
        mock_s3.download_file.assert_called_once_with(
            "bucket", "agents/agent.py", index.loaded_module_path()
        )

    def test_non_404_error_not_caught(self):
        """A non-404 ClientError (e.g. AccessDenied) propagates immediately."""
        from botocore.exceptions import ClientError
        index = _fresh_index()
        mock_s3 = MagicMock()
        mock_s3.download_file.side_effect = _make_client_error("AccessDenied")

        with patch("index.boto3") as mock_boto3:
            mock_boto3.client.return_value = mock_s3
            with pytest.raises(ClientError) as exc_info:
                index.load_file_from_s3_into_tmp(
                    "bucket", "agent.py", record_id="rec-42"
                )
            assert exc_info.value.response['Error']['Code'] == 'AccessDenied'

        # Only one call — did not attempt legacy fallback
        mock_s3.download_file.assert_called_once()


class TestBoundRecordReadsItsOwnKeyOnly:
    """CIT-625: a record with codeSha256 / codeKey never reads the flat key."""

    CODE = b"def handler(event, context):\n    return 1\n"
    SHA = hashlib.sha256(CODE).hexdigest()

    def _download_writes_code(self, mock_s3, keys_present):
        def side_effect(bucket, key, path):
            if key not in keys_present:
                raise _make_client_error("NoSuchKey")
            with open(path, "wb") as fh:
                fh.write(self.CODE)

        mock_s3.download_file.side_effect = side_effect

    def test_digest_bearing_record_loads_scoped_key_and_verifies(self, capsys):
        index = _fresh_index()
        mock_s3 = MagicMock()
        self._download_writes_code(mock_s3, {"agents/rec-42/agent.py"})

        with patch("index.boto3") as mock_boto3:
            mock_boto3.client.return_value = mock_s3
            index.load_file_from_s3_into_tmp(
                "bucket", "agent.py", record_id="rec-42", expected_sha256=self.SHA,
            )

        mock_s3.download_file.assert_called_once_with(
            "bucket", "agents/rec-42/agent.py", index.loaded_module_path()
        )
        assert os.path.exists(index.loaded_module_path())
        assert _fallback_metrics(capsys.readouterr().out) == []

    def test_missing_scoped_object_raises_without_a_flat_read(self):
        index = _fresh_index()
        mock_s3 = MagicMock()
        self._download_writes_code(mock_s3, {"agents/agent.py"})  # flat copy exists

        with patch("index.boto3") as mock_boto3:
            mock_boto3.client.return_value = mock_s3
            with pytest.raises(Exception) as exc_info:
                index.load_file_from_s3_into_tmp(
                    "bucket", "agent.py", record_id="rec-42",
                    expected_sha256=self.SHA,
                )

        assert exc_info.value.response["Error"]["Code"] == "NoSuchKey"
        mock_s3.download_file.assert_called_once()
        assert mock_s3.download_file.call_args.args[1] == "agents/rec-42/agent.py"

    def test_digest_mismatch_raises_and_removes_the_file(self):
        index = _fresh_index()
        mock_s3 = MagicMock()
        self._download_writes_code(mock_s3, {"agents/rec-42/agent.py"})

        with patch("index.boto3") as mock_boto3:
            mock_boto3.client.return_value = mock_s3
            with pytest.raises(ValueError, match="digest mismatch"):
                index.load_file_from_s3_into_tmp(
                    "bucket", "agent.py", record_id="rec-42",
                    expected_sha256="0" * 64,
                )

        assert not os.path.exists(index.loaded_module_path())

    def test_code_key_without_digest_still_reads_scoped_key_only(self):
        index = _fresh_index()
        mock_s3 = MagicMock()
        self._download_writes_code(mock_s3, {"agents/agent.py"})

        with patch("index.boto3") as mock_boto3:
            mock_boto3.client.return_value = mock_s3
            with pytest.raises(Exception):
                index.load_file_from_s3_into_tmp(
                    "bucket", "agent.py", record_id="rec-42",
                    code_key="agents/rec-42/agent.py",
                )

        mock_s3.download_file.assert_called_once()
        assert mock_s3.download_file.call_args.args[1] == "agents/rec-42/agent.py"

    def test_code_key_naming_another_record_is_refused(self):
        index = _fresh_index()
        mock_s3 = MagicMock()

        with patch("index.boto3") as mock_boto3:
            mock_boto3.client.return_value = mock_s3
            with pytest.raises(ValueError, match="does not match"):
                index.load_file_from_s3_into_tmp(
                    "bucket", "agent.py", record_id="rec-42",
                    code_key="agents/rec-99/agent.py",
                )

        mock_s3.download_file.assert_not_called()

    def test_bound_record_without_a_record_id_is_refused(self):
        index = _fresh_index()
        mock_s3 = MagicMock()

        with patch("index.boto3") as mock_boto3:
            mock_boto3.client.return_value = mock_s3
            with pytest.raises(ValueError, match="no record id"):
                index.load_file_from_s3_into_tmp(
                    "bucket", "agent.py", expected_sha256=self.SHA,
                )

        mock_s3.download_file.assert_not_called()

    def test_traversal_in_file_name_cannot_leave_the_record_prefix(self):
        index = _fresh_index()
        mock_s3 = MagicMock()
        self._download_writes_code(mock_s3, {"agents/rec-42/agent.py"})

        with patch("index.boto3") as mock_boto3:
            mock_boto3.client.return_value = mock_s3
            index.load_file_from_s3_into_tmp(
                "bucket", "../../other/agent.py", record_id="rec-42",
                expected_sha256=self.SHA,
            )

        assert mock_s3.download_file.call_args.args[1] == "agents/rec-42/agent.py"


class TestLoadConfigMergesCodeBinding:
    """A thin pointer row has no digest; the canonical row's binding must win."""

    def _table(self, pointer, canonical):
        table = MagicMock()
        table.get_item.side_effect = lambda Key: {
            "Item": {pointer["agentId"]: pointer, canonical["agentId"]: canonical}[Key["agentId"]]
        }
        return table

    def test_binding_fields_come_from_the_canonical_row(self):
        index = _fresh_index()
        pointer = {"agentId": "my-agent", "_canonicalRecordId": "rec-1", "config": {}}
        canonical = {
            "agentId": "rec-1", "config": {"filename": "a.py"},
            "codeSha256": "a" * 64, "codeKey": "agents/rec-1/a.py",
        }
        resource = MagicMock()
        resource.Table.return_value = self._table(pointer, canonical)

        with patch.object(index, "_get_dynamodb", return_value=resource):
            item = index.load_config_from_dynamodb("my-agent")

        assert item["agentId"] == "rec-1"
        assert item["codeSha256"] == "a" * 64
        assert item["codeKey"] == "agents/rec-1/a.py"

    def test_canonical_row_without_binding_adds_none(self):
        index = _fresh_index()
        pointer = {"agentId": "my-agent", "_canonicalRecordId": "rec-1", "config": {}}
        canonical = {"agentId": "rec-1", "config": {"filename": "a.py"}}
        resource = MagicMock()
        resource.Table.return_value = self._table(pointer, canonical)

        with patch.object(index, "_get_dynamodb", return_value=resource):
            item = index.load_config_from_dynamodb("my-agent")

        assert "codeSha256" not in item
        assert "codeKey" not in item
