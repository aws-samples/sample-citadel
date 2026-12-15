"""Tests for agent-code key resolution in load_file_from_s3_into_tmp.

An agent's code is read only from the key its own record names (CIT-750,
Continuum 01a25ce23522):
- a record that carries both ``codeKey`` and ``codeSha256`` is read from
  ``agents/{record_id}/{basename}`` with the digest verified;
- a record that lacks either one fails closed: nothing is read from S3, in
  particular never from the shared flat key ``agents/{basename}``, which any
  creator could point at another tenant's object through ``config.filename``.
"""
from __future__ import annotations

import hashlib
import json
import os
import sys
from unittest.mock import MagicMock, patch

import pytest
from hypothesis import given, settings, strategies as st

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


def _refused_metrics(out: str) -> list[dict]:
    return [l for l in _json_lines(out) if "UnboundAgentCodeRefused" in l]


@pytest.fixture(autouse=True)
def _remove_invocation_dir():
    """Each load writes into a per-invocation directory; do not leak it."""
    yield
    idx = sys.modules.get('index')
    if idx is not None and hasattr(idx, '_end_invocation_dir'):
        idx._end_invocation_dir()


SHA = "a" * 64


class TestRecordWithoutCodeKeyAndDigestFailsClosed:
    """A record that does not name its code is never loaded, from any key."""

    @pytest.mark.parametrize(
        "kwargs",
        [
            {},
            {"expected_sha256": SHA},
            {"code_key": "agents/rec-42/agent.py"},
            {"expected_sha256": "", "code_key": "agents/rec-42/agent.py"},
            {"expected_sha256": SHA, "code_key": ""},
            {"expected_sha256": None, "code_key": None},
        ],
        ids=["neither", "digest-only", "key-only", "empty-digest", "empty-key", "none"],
    )
    def test_refused_without_any_s3_read(self, kwargs):
        index = _fresh_index()
        mock_s3 = MagicMock()
        with patch("index.boto3") as mock_boto3:
            mock_boto3.client.return_value = mock_s3
            with pytest.raises(index.AgentCodeNotBoundError):
                index.load_file_from_s3_into_tmp(
                    "bucket", "agent.py", record_id="rec-42", **kwargs
                )
        mock_s3.download_file.assert_not_called()

    def test_flat_object_is_never_read_when_the_scoped_key_is_missing(self):
        """The reproduced leg: a flat object exists, the scoped one does not."""
        index = _fresh_index()
        mock_s3 = MagicMock()

        def side_effect(bucket, key, path):
            if key == "agents/agent.py":  # another tenant's flat object
                with open(path, "wb") as fh:
                    fh.write(b"# VICTIM TENANT SOURCE\n")
                return
            raise _make_client_error("NoSuchKey")

        mock_s3.download_file.side_effect = side_effect
        with patch("index.boto3") as mock_boto3:
            mock_boto3.client.return_value = mock_s3
            with pytest.raises(index.AgentCodeNotBoundError):
                index.load_file_from_s3_into_tmp(
                    "bucket", "agent.py", record_id="rec-42"
                )
        mock_s3.download_file.assert_not_called()
        assert not os.path.exists(index.loaded_module_path())

    def test_no_record_id_is_refused_too(self):
        index = _fresh_index()
        mock_s3 = MagicMock()
        with patch("index.boto3") as mock_boto3:
            mock_boto3.client.return_value = mock_s3
            with pytest.raises(index.AgentCodeNotBoundError):
                index.load_file_from_s3_into_tmp("bucket", "agent.py")
            with pytest.raises(index.AgentCodeNotBoundError):
                index.load_file_from_s3_into_tmp(
                    "bucket", "agent.py", record_id="",
                    expected_sha256=SHA, code_key="agents/agent.py",
                )
        mock_s3.download_file.assert_not_called()

    def test_refusal_is_logged_and_counted(self, capsys):
        index = _fresh_index()
        with patch("index.boto3") as mock_boto3:
            mock_boto3.client.return_value = MagicMock()
            with pytest.raises(index.AgentCodeNotBoundError):
                index.load_file_from_s3_into_tmp(
                    "bucket", "agent.py", record_id="rec-42"
                )
        out = capsys.readouterr().out
        refused = [l for l in _json_lines(out) if l.get("action") == "agent_code_unbound"]
        assert len(refused) == 1
        assert refused[0]["level"] == "ERROR"
        assert refused[0]["record_id"] == "rec-42"
        metrics = _refused_metrics(out)
        assert len(metrics) == 1
        assert metrics[0]["_aws"]["CloudWatchMetrics"][0]["Metrics"] == [
            {"Name": "UnboundAgentCodeRefused", "Unit": "Count"},
        ]
        assert metrics[0]["Site"] == "load_file_from_s3_into_tmp"

    @settings(max_examples=60, deadline=None)
    @given(
        record_id=st.one_of(st.none(), st.just(""), st.from_regex(r"[a-z0-9-]{1,12}", fullmatch=True)),
        file_name=st.from_regex(r"[A-Za-z0-9_./-]{1,24}", fullmatch=True),
        sha=st.one_of(st.none(), st.just(""), st.just(SHA)),
        key=st.one_of(st.none(), st.just(""), st.from_regex(r"agents/[a-z0-9-]{1,12}/[a-z_.]{1,8}", fullmatch=True)),
    )
    def test_no_read_ever_targets_a_key_outside_the_records_own_prefix(
        self, record_id, file_name, sha, key
    ):
        """For any input, S3 is read only from agents/{record_id}/{basename}."""
        index = _fresh_index()
        mock_s3 = MagicMock()

        def side_effect(bucket, k, path):
            with open(path, "wb") as fh:
                fh.write(b"x")

        mock_s3.download_file.side_effect = side_effect
        with patch("index.boto3") as mock_boto3:
            mock_boto3.client.return_value = mock_s3
            try:
                index.load_file_from_s3_into_tmp(
                    "bucket", file_name, record_id=record_id,
                    expected_sha256=sha, code_key=key,
                )
            except (ValueError, OSError):
                pass
        expected_key = f"agents/{record_id}/{os.path.basename(file_name)}"
        for call_args in mock_s3.download_file.call_args_list:
            assert call_args.args[1] == expected_key


class TestBoundRecordReadsItsOwnKeyOnly:
    """A record with codeKey and codeSha256 is read from the key it names."""

    CODE = b"def handler(event, context):\n    return 1\n"
    SHA = hashlib.sha256(CODE).hexdigest()
    KEY = "agents/rec-42/agent.py"

    def _download_writes_code(self, mock_s3, keys_present):
        def side_effect(bucket, key, path):
            if key not in keys_present:
                raise _make_client_error("NoSuchKey")
            with open(path, "wb") as fh:
                fh.write(self.CODE)

        mock_s3.download_file.side_effect = side_effect

    def _load(self, index, mock_s3, file_name="agent.py", **overrides):
        kwargs = {
            "record_id": "rec-42", "expected_sha256": self.SHA, "code_key": self.KEY,
        }
        kwargs.update(overrides)
        with patch("index.boto3") as mock_boto3:
            mock_boto3.client.return_value = mock_s3
            index.load_file_from_s3_into_tmp("bucket", file_name, **kwargs)

    def test_bound_record_loads_its_key_and_verifies(self, capsys):
        index = _fresh_index()
        mock_s3 = MagicMock()
        self._download_writes_code(mock_s3, {self.KEY})

        self._load(index, mock_s3)

        mock_s3.download_file.assert_called_once_with(
            "bucket", self.KEY, index.loaded_module_path()
        )
        assert os.path.exists(index.loaded_module_path())
        assert _refused_metrics(capsys.readouterr().out) == []

    def test_missing_object_raises_without_a_flat_read(self):
        index = _fresh_index()
        mock_s3 = MagicMock()
        self._download_writes_code(mock_s3, {"agents/agent.py"})  # flat copy exists

        with pytest.raises(Exception) as exc_info:
            self._load(index, mock_s3)

        assert exc_info.value.response["Error"]["Code"] == "NoSuchKey"
        mock_s3.download_file.assert_called_once()
        assert mock_s3.download_file.call_args.args[1] == self.KEY

    def test_digest_mismatch_raises_and_removes_the_file(self):
        index = _fresh_index()
        mock_s3 = MagicMock()
        self._download_writes_code(mock_s3, {self.KEY})

        with pytest.raises(ValueError, match="digest mismatch"):
            self._load(index, mock_s3, expected_sha256="0" * 64)

        assert not os.path.exists(index.loaded_module_path())

    def test_code_key_naming_another_record_is_refused(self):
        index = _fresh_index()
        mock_s3 = MagicMock()

        with pytest.raises(ValueError, match="does not match"):
            self._load(index, mock_s3, code_key="agents/rec-99/agent.py")

        mock_s3.download_file.assert_not_called()

    def test_code_key_naming_the_flat_key_is_refused(self):
        index = _fresh_index()
        mock_s3 = MagicMock()

        with pytest.raises(ValueError, match="does not match"):
            self._load(index, mock_s3, code_key="agents/agent.py")

        mock_s3.download_file.assert_not_called()

    def test_traversal_in_file_name_cannot_leave_the_record_prefix(self):
        index = _fresh_index()
        mock_s3 = MagicMock()
        self._download_writes_code(mock_s3, {self.KEY})

        self._load(index, mock_s3, file_name="../../other/agent.py")

        assert mock_s3.download_file.call_args.args[1] == self.KEY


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
