"""Per-job private directory for the fabricator's write and upload tools.

The fabricator Lambda environment is reused across tenants, and the job
directory used to be /tmp itself, so one job's generated code was visible to
(and uploadable by) the next. Contract pinned here:

* ``write_job_file`` and the upload tools work inside a fresh private (0700)
  directory created under the job root, not the job root itself.
* Paths that escape that directory are refused: absolute paths, traversal,
  and symlinks, both on write and on upload.
* ``process_event`` removes the directory when the job ends, on success and on
  failure.

Every test points ``_JOB_ROOT`` at a pytest directory, so the real /tmp is
never written to.
"""
import os
import stat
import sys
from unittest.mock import MagicMock, patch

import pytest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

os.environ.setdefault("TOOL_CONFIG_TABLE", "fake-tool-table")
os.environ.setdefault("AGENT_CONFIG_TABLE", "fake-agent-table")
os.environ.setdefault("AGENT_BUCKET_NAME", "fake-bucket")
os.environ.setdefault("COMPLETION_BUS_NAME", "fake-bus")
os.environ.setdefault("WORKER_QUEUE_URL", "https://sqs.fake/queue")

import index  # noqa: E402
from fabrication_context import (  # noqa: E402
    fabrication_job_id,
    fabrication_org_id,
    fabrication_tool_keys,
)

CODE = "def f():\n    return 1\n"


@pytest.fixture()
def job_root(tmp_path, monkeypatch):
    root = tmp_path / "tmp"
    root.mkdir()
    monkeypatch.setattr(index, "_JOB_ROOT", str(root))
    monkeypatch.setattr(index, "_JOB_DIR", None)
    monkeypatch.setattr(index, "_owned_job_dir", None)
    monkeypatch.setenv("AGENT_BUCKET_NAME", "test-bucket")
    fabrication_org_id.set("")
    fabrication_job_id.set("")
    fabrication_tool_keys.set(None)
    yield root
    index._end_job_dir()


class TestWritesLandInThePrivateJobDirectory:
    def test_write_job_file_writes_inside_a_new_directory_under_the_root(self, job_root):
        written = index.write_job_file("tool.py", CODE)

        job_dir = os.path.dirname(written)
        assert os.path.dirname(job_dir) == str(job_root)
        assert os.path.basename(written) == "tool.py"
        assert open(written).read() == CODE

    def test_the_job_directory_is_private(self, job_root):
        written = index.write_job_file("tool.py", CODE)

        mode = stat.S_IMODE(os.stat(os.path.dirname(written)).st_mode)
        assert mode == 0o700

    def test_nothing_is_written_directly_into_the_shared_root(self, job_root):
        index.write_job_file("tool.py", CODE)

        assert not (job_root / "tool.py").exists()

    def test_one_job_reuses_one_directory(self, job_root):
        first = index.write_job_file("a.py", CODE)
        second = index.write_job_file("b.py", CODE)

        assert os.path.dirname(first) == os.path.dirname(second)

    def test_a_later_job_gets_a_different_directory_and_cannot_see_earlier_files(self, job_root):
        first = index.write_job_file("secret_tool.py", CODE)
        index._end_job_dir()
        second = index.write_job_file("other.py", CODE)

        assert os.path.dirname(first) != os.path.dirname(second)
        assert not os.path.exists(first)
        assert os.listdir(os.path.dirname(second)) == ["other.py"]


class TestPathEscapesAreRefused:
    @pytest.mark.parametrize("name", ["/etc/passwd", "../x.py", "a/../../x.py", "\\abs.py"])
    def test_write_job_file_refuses_escaping_names(self, job_root, name):
        with pytest.raises(ValueError):
            index.write_job_file(name, CODE)

        written = [f for _d, _s, files in os.walk(job_root) for f in files]
        assert written == []

    def test_write_job_file_refuses_to_write_through_a_symlink_out_of_the_job_dir(
        self, job_root, tmp_path
    ):
        written = index.write_job_file("seed.py", CODE)
        job_dir = os.path.dirname(written)
        outside = tmp_path / "outside"
        outside.mkdir()
        os.symlink(str(outside), os.path.join(job_dir, "escape"))

        with pytest.raises(ValueError, match="escapes job directory"):
            index.write_job_file("escape/pwned.py", CODE)

        assert list(outside.iterdir()) == []

    @pytest.mark.parametrize("fn_name", ["upload_tool_to_s3", "upload_agent_to_s3"])
    def test_upload_refuses_the_shared_root_even_for_a_file_that_exists_there(
        self, job_root, fn_name
    ):
        index.write_job_file("seed.py", CODE)  # creates the job dir
        shared = job_root / "tenant_a.py"
        shared.write_text(CODE)

        with patch("index.boto3") as mock_boto:
            mock_boto.client.return_value = MagicMock()
            with pytest.raises(ValueError, match="not inside the job directory"):
                getattr(index, fn_name)(str(shared))

    def test_upload_accepts_the_path_returned_by_write_job_file(self, job_root):
        written = index.write_job_file("ok_tool.py", CODE)
        s3 = MagicMock()

        with patch("index.boto3") as mock_boto:
            mock_boto.client.return_value = s3
            index.upload_tool_to_s3(written)

        s3.put_object.assert_called_once()

    def test_upload_accepts_a_plain_file_name_relative_to_the_job_directory(self, job_root):
        index.write_job_file("rel_tool.py", CODE)
        s3 = MagicMock()

        with patch("index.boto3") as mock_boto:
            mock_boto.client.return_value = s3
            index.upload_tool_to_s3("rel_tool.py")

        s3.put_object.assert_called_once()


class TestJobDirectoryRemovedWhenTheJobEnds:
    def _event(self):
        return {
            "orchestration_id": "sess-1",
            "agent_use_id": "MyAgent",
            "node": "fabricator",
            "agent_input": {"taskDetails": "Create an agent that does things"},
            "agent_index": 0,
            "total_agents": 1,
            "org_id": "org-test",
        }

    def _run(self, agent):
        with patch.object(index, "_write_fabrication_status"), \
                patch.object(index, "check_design_assessment"), \
                patch.object(index, "create_agent_fabricator") as mk, \
                patch.object(index, "publish_intake_progress"), \
                patch.object(index, "publish_fabrication_event"):
            mk.return_value = agent
            return index.process_event(self._event(), {}, request_type="agent-creation")

    def test_removed_after_a_successful_job(self, job_root):
        seen = []

        def agent(*_a, **_k):
            seen.append(index.write_job_file("agent.py", CODE))
            return MagicMock()

        self._run(agent)

        assert len(seen) == 1
        assert not os.path.exists(os.path.dirname(seen[0]))
        assert index._JOB_DIR is None

    def test_removed_after_a_failed_job(self, job_root):
        seen = []

        def agent(*_a, **_k):
            seen.append(index.write_job_file("agent.py", CODE))
            raise RuntimeError("model exploded")

        with pytest.raises(RuntimeError):
            self._run(agent)

        assert not os.path.exists(os.path.dirname(seen[0]))
        assert index._JOB_DIR is None

    def test_removal_never_touches_a_directory_the_job_did_not_create(self, tmp_path, monkeypatch):
        injected = tmp_path / "preexisting"
        injected.mkdir()
        (injected / "keep.py").write_text(CODE)
        monkeypatch.setattr(index, "_JOB_DIR", str(injected))
        monkeypatch.setattr(index, "_owned_job_dir", None)

        index._end_job_dir()

        assert (injected / "keep.py").exists()
