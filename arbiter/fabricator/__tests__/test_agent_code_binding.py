"""CIT-625: a fabricated agent record is bound to the code its job uploaded.

Covers:
- upload_agent_to_s3 records ``basename -> (s3_key, sha256)`` in the per-job map
- store_agent_config_registry refuses a file_name this job did not upload
- the record is created with ``codeSha256`` (digest computed at upload time)
- the job object is copied server-side to ``agents/{recordId}/{basename}`` and
  ``codeKey`` + ``codeSha256`` are stamped on the record
- a failed copy or stamp deletes the record and fails the registration, so no
  record exists whose code is unbound
- an idempotent re-registration of an existing record writes no content
- process_event installs the per-job maps as real dict objects
"""
from __future__ import annotations

import hashlib
import json
import os
import sys
from unittest.mock import MagicMock, patch

import pytest
from botocore.exceptions import ClientError

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

os.environ.setdefault("TOOL_CONFIG_TABLE", "fake-tool-table")
os.environ.setdefault("AGENT_CONFIG_TABLE", "fake-agent-table")
os.environ.setdefault("AGENT_BUCKET_NAME", "fake-bucket")
os.environ.setdefault("COMPLETION_BUS_NAME", "fake-bus")
os.environ.setdefault("WORKER_QUEUE_URL", "https://sqs.fake/queue")
os.environ.setdefault("REGISTRY_ID", "fake-registry-id")
os.environ.setdefault("AWS_DEFAULT_REGION", "us-west-2")

import index  # noqa: E402
from common.spec_binding import FabricationError  # noqa: E402
from fabrication_context import (  # noqa: E402
    fabrication_agent_uploads,
    fabrication_job_id,
    fabrication_org_id,
    fabrication_tool_keys,
    lookup_agent_upload,
    record_agent_upload,
)

BUCKET = "test-bucket"
CODE = b"def handler(event, context):\n    return 'ok'\n"
SHA = hashlib.sha256(CODE).hexdigest()
JOB_KEY = "agents/org-a/job-1/my_agent.py"
RECORD_ID = "rec-0001"
SCHEMA = {
    "type": "object",
    "properties": {"q": {"type": "string", "description": "query"}},
    "required": ["q"],
}


class StatefulS3Fake:
    """In-memory S3 honouring IfNoneMatch and server-side copy."""

    def __init__(self):
        self.objects: dict[tuple[str, str], bytes] = {}
        self.copy_error: Exception | None = None

    def put_object(self, *, Bucket, Key, Body, IfNoneMatch=None, **kwargs):
        if IfNoneMatch == "*" and (Bucket, Key) in self.objects:
            raise ClientError(
                {"Error": {"Code": "PreconditionFailed", "Message": "exists"}},
                "PutObject",
            )
        self.objects[(Bucket, Key)] = Body if isinstance(Body, bytes) else Body.read()

    def copy_object(self, *, Bucket, Key, CopySource, **kwargs):
        if self.copy_error is not None:
            raise self.copy_error
        src = (CopySource["Bucket"], CopySource["Key"])
        if src not in self.objects:
            raise ClientError(
                {"Error": {"Code": "NoSuchKey", "Message": "missing"}}, "CopyObject",
            )
        self.objects[(Bucket, Key)] = self.objects[src]


def _registry_client(record_id: str = RECORD_ID, existing=None) -> MagicMock:
    client = MagicMock()
    client.list_registry_records.return_value = {"registryRecords": existing or []}
    client.create_registry_record.return_value = {
        "recordArn": f"arn:aws:bedrock-agentcore:us-west-2:123456789012:registry/r/record/{record_id}",
        "recordId": record_id,
        "status": "DRAFT",
    }
    return client


@pytest.fixture(autouse=True)
def _isolated(monkeypatch):
    index._reset_registry_client_for_test()
    monkeypatch.setenv("AGENT_BUCKET_NAME", BUCKET)
    monkeypatch.setenv("REGISTRY_ID", "fake-registry-id")
    # This module checks the refusal, so it starts from an empty job state
    # instead of the permissive default in conftest.py.
    fabrication_agent_uploads.set({})
    fabrication_tool_keys.set({})
    yield
    fabrication_agent_uploads.set(None)
    fabrication_tool_keys.set(None)
    fabrication_org_id.set("")
    fabrication_job_id.set("")
    index._reset_registry_client_for_test()


@pytest.fixture()
def s3():
    fake = StatefulS3Fake()
    fake.objects[(BUCKET, JOB_KEY)] = CODE
    return fake


def _store(client, s3_fake, file_name="my_agent.py", agent_id="my-agent", **kwargs):
    with patch.object(index, "_get_registry_client", return_value=client), \
            patch.object(index.boto3, "client", return_value=s3_fake):
        return index.store_agent_config_registry.__wrapped__(
            file_name=file_name,
            agent_id=agent_id,
            llm_tool_schema=SCHEMA,
            agent_description="Looks things up",
            org_id="org-a",
            **kwargs,
        )


def _created_metadata(client) -> dict:
    kwargs = client.create_registry_record.call_args.kwargs
    return json.loads(kwargs["descriptors"]["custom"]["data"])


def _stamped_metadata(client) -> dict:
    kwargs = client.update_registry_record.call_args.kwargs
    data = kwargs["descriptors"]["optionalValue"]["custom"]["optionalValue"]["data"]
    return json.loads(data["optionalValue"])


# ---------------------------------------------------------------------------
# upload_agent_to_s3 records the upload
# ---------------------------------------------------------------------------

class TestUploadRecordsAgentFile:

    def test_upload_agent_to_s3_records_key_and_digest(self, tmp_path, monkeypatch):
        monkeypatch.setattr("index._JOB_DIR", str(tmp_path))
        (tmp_path / "my_agent.py").write_bytes(CODE)
        fabrication_org_id.set("org-a")
        fabrication_job_id.set("job-1")
        fake = StatefulS3Fake()

        with patch.object(index.boto3, "client", return_value=fake):
            returned = index.upload_agent_to_s3.__wrapped__(str(tmp_path / "my_agent.py"))

        assert returned == SHA
        assert lookup_agent_upload("my_agent.py") == (JOB_KEY, SHA)

    def test_unknown_basename_is_not_recorded(self):
        record_agent_upload("a.py", "agents/o/j/a.py", "f" * 64)

        assert lookup_agent_upload("b.py") is None


# ---------------------------------------------------------------------------
# Refusal of a file this job did not upload
# ---------------------------------------------------------------------------

class TestRefusesUnuploadedFile:

    def test_unuploaded_file_name_is_refused(self, s3):
        client = _registry_client()

        with pytest.raises(FabricationError, match="was not uploaded"):
            _store(client, s3, file_name="victim_agent.py")

        client.create_registry_record.assert_not_called()

    def test_path_prefix_does_not_hide_the_basename(self, s3):
        client = _registry_client()

        with pytest.raises(FabricationError, match="was not uploaded"):
            _store(client, s3, file_name="../../agents/victim_agent.py")

        client.create_registry_record.assert_not_called()

    def test_refusal_copies_nothing(self, s3):
        client = _registry_client()

        with pytest.raises(FabricationError):
            _store(client, s3, file_name="victim_agent.py")

        assert set(s3.objects) == {(BUCKET, JOB_KEY)}

    def test_another_files_upload_does_not_authorise_this_name(self, s3):
        record_agent_upload("other.py", "agents/org-a/job-1/other.py", "a" * 64)
        client = _registry_client()

        with pytest.raises(FabricationError, match="was not uploaded"):
            _store(client, s3, file_name="my_agent.py")


# ---------------------------------------------------------------------------
# Binding after create
# ---------------------------------------------------------------------------

class TestBindsCodeToRecord:

    @pytest.fixture(autouse=True)
    def _uploaded(self):
        record_agent_upload("my_agent.py", JOB_KEY, SHA)

    def test_record_is_created_with_the_upload_digest(self, s3):
        client = _registry_client()

        assert _store(client, s3) is True

        assert _created_metadata(client)["codeSha256"] == SHA

    def test_object_exists_at_the_record_scoped_key(self, s3):
        client = _registry_client()

        _store(client, s3)

        assert s3.objects[(BUCKET, f"agents/{RECORD_ID}/my_agent.py")] == CODE
        assert (
            hashlib.sha256(s3.objects[(BUCKET, f"agents/{RECORD_ID}/my_agent.py")]).hexdigest()
            == SHA
        )

    def test_record_is_stamped_with_code_key_and_digest(self, s3):
        client = _registry_client()

        _store(client, s3)

        stamped = _stamped_metadata(client)
        assert stamped["codeKey"] == f"agents/{RECORD_ID}/my_agent.py"
        assert stamped["codeSha256"] == SHA

    def test_stamp_targets_the_new_record(self, s3):
        client = _registry_client()

        _store(client, s3)

        kwargs = client.update_registry_record.call_args.kwargs
        assert kwargs["recordId"] == RECORD_ID
        assert kwargs["registryId"] == "fake-registry-id"

    def test_stamp_keeps_the_rest_of_the_metadata(self, s3):
        client = _registry_client()

        _store(client, s3)

        created = _created_metadata(client)
        stamped = _stamped_metadata(client)
        assert {k: v for k, v in stamped.items() if k not in ("codeKey",)} == created

    def test_digest_is_the_upload_digest_not_a_model_value(self, s3):
        client = _registry_client()
        record_agent_upload("my_agent.py", JOB_KEY, "b" * 64)

        _store(client, s3, file_name="/some/dir/my_agent.py")

        assert _created_metadata(client)["codeSha256"] == "b" * 64

    def test_record_is_not_submitted_for_approval(self, s3):
        client = _registry_client()

        _store(client, s3)

        client.submit_registry_record_for_approval.assert_not_called()
        client.delete_registry_record.assert_not_called()

    def test_record_coordinates_are_stashed_after_binding(self, s3):
        client = _registry_client()
        run_state = MagicMock()
        run_state.agent_record_info = {}

        with patch.object(index, "_registration_run_state", run_state):
            _store(client, s3)

        assert run_state.agent_record_info["my-agent"] == (RECORD_ID, "my-agent")


# ---------------------------------------------------------------------------
# No half-bound record
# ---------------------------------------------------------------------------

class TestFailedBindingLeavesNoRecord:

    @pytest.fixture(autouse=True)
    def _uploaded(self):
        record_agent_upload("my_agent.py", JOB_KEY, SHA)

    def test_copy_failure_deletes_the_record(self, s3):
        s3.copy_error = ClientError(
            {"Error": {"Code": "AccessDenied", "Message": "no"}}, "CopyObject",
        )
        client = _registry_client()

        with pytest.raises(FabricationError, match="could not bind"):
            _store(client, s3)

        client.delete_registry_record.assert_called_once_with(
            registryId="fake-registry-id", recordId=RECORD_ID,
        )

    def test_copy_failure_does_not_stamp_or_submit(self, s3):
        s3.copy_error = RuntimeError("boom")
        client = _registry_client()

        with pytest.raises(FabricationError):
            _store(client, s3)

        client.update_registry_record.assert_not_called()
        client.submit_registry_record_for_approval.assert_not_called()

    def test_stamp_failure_deletes_the_record(self, s3):
        client = _registry_client()
        client.update_registry_record.side_effect = RuntimeError("throttled")

        with pytest.raises(FabricationError, match="could not bind"):
            _store(client, s3)

        client.delete_registry_record.assert_called_once()

    def test_failed_binding_does_not_report_the_record_as_registered(self, s3):
        s3.copy_error = RuntimeError("boom")
        client = _registry_client()
        run_state = MagicMock()
        run_state.agent_record_info = {}

        with patch.object(index, "_registration_run_state", run_state):
            with pytest.raises(FabricationError):
                _store(client, s3)

        assert run_state.agent_record_info == {}

    def test_error_says_when_the_record_was_removed(self, s3):
        s3.copy_error = RuntimeError("boom")
        client = _registry_client()

        with pytest.raises(FabricationError, match="was removed"):
            _store(client, s3)

    def test_error_says_when_the_record_could_not_be_removed(self, s3):
        s3.copy_error = RuntimeError("boom")
        client = _registry_client()
        client.delete_registry_record.side_effect = RuntimeError("denied")

        with pytest.raises(FabricationError, match="NOT removed"):
            _store(client, s3)

    def test_unremoved_record_still_carries_the_digest(self, s3):
        """Readers refuse a digest-bearing record with no scoped object."""
        s3.copy_error = RuntimeError("boom")
        client = _registry_client()
        client.delete_registry_record.side_effect = RuntimeError("denied")

        with pytest.raises(FabricationError):
            _store(client, s3)

        assert _created_metadata(client)["codeSha256"] == SHA

    def test_failure_publishes_the_fabrication_failed_event(self, s3):
        s3.copy_error = RuntimeError("boom")
        client = _registry_client()

        with patch.object(index, "publish_fabrication_event") as publish:
            with pytest.raises(FabricationError):
                _store(client, s3)

        assert publish.call_args.kwargs["event_type"] == "agent.fabrication.failed"


# ---------------------------------------------------------------------------
# Idempotent re-registration
# ---------------------------------------------------------------------------

class TestExistingRecordIsNotRebound:

    def test_existing_record_writes_no_content(self, s3):
        client = _registry_client(
            existing=[{
                "recordId": "rec-existing",
                "name": "my-agent",
                "descriptors": {"custom": {"data": json.dumps({"orgId": "org-a"})}},
            }],
        )
        client.get_registry_record.return_value = {
            "status": "APPROVED",
            "descriptors": {"custom": {"data": json.dumps({"orgId": "org-a"})}},
        }

        assert _store(client, s3) is True

        client.create_registry_record.assert_not_called()
        client.update_registry_record.assert_not_called()
        assert set(s3.objects) == {(BUCKET, JOB_KEY)}


# ---------------------------------------------------------------------------
# process_event installs shared maps
# ---------------------------------------------------------------------------

def _run_process_event(inside):
    """Run process_event with ``inside`` standing in for the fabricator run."""
    with patch("index.check_design_assessment"), \
         patch("index.call_with_transient_retry", side_effect=lambda fn, **kw: inside()), \
         patch("index._write_fabrication_status"), \
         patch("index.publish_intake_progress"), \
         patch("index.publish_fabrication_event"), \
         patch("index.set_fabrication_deadline"), \
         patch("index.clear_fabrication_deadline"):
        event = {
            "orchestration_id": "orch-1",
            "agent_use_id": "agent-1",
            "org_id": "org-a",
            "agent_input": {"taskDetails": "build an agent"},
        }
        # Third positional parameter of arbiter/fabricator/index.py:process_event
        # (request_type); workerWrapper/index.py declares a different third name.
        index.process_event(event, {}, "tool-creation")


class TestProcessEventInstallsMaps:

    def test_maps_are_empty_dicts_when_the_run_starts(self):
        fabrication_agent_uploads.set(None)
        fabrication_tool_keys.set(None)
        seen = {}

        def inside():
            seen["agents"] = fabrication_agent_uploads.get(None)
            seen["tools"] = fabrication_tool_keys.get(None)

        _run_process_event(inside)

        assert seen == {"agents": {}, "tools": {}}

    def test_an_upload_in_one_context_is_visible_to_a_later_copied_context(self):
        """Each tool call may run in a copied context; the dict is shared."""
        import contextvars

        def inside():
            contextvars.copy_context().run(
                record_agent_upload, "my_agent.py", JOB_KEY, SHA,
            )
            seen["found"] = contextvars.copy_context().run(
                lookup_agent_upload, "my_agent.py",
            )

        seen = {}
        _run_process_event(inside)

        assert seen["found"] == (JOB_KEY, SHA)

    def test_a_lazily_created_map_would_not_be_shared(self):
        """Why process_event installs the dict up front."""
        import contextvars

        fabrication_agent_uploads.set(None)
        contextvars.copy_context().run(record_agent_upload, "my_agent.py", JOB_KEY, SHA)

        assert lookup_agent_upload("my_agent.py") is None

    def test_agent_uploads_are_cleared_after_the_run(self):
        def inside():
            record_agent_upload("my_agent.py", JOB_KEY, SHA)

        _run_process_event(inside)

        assert fabrication_agent_uploads.get(None) is None
