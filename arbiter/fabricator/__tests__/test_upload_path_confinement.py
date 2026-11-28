"""Upload tools may only read regular files the job wrote under its own job dir.

``upload_agent_to_s3`` / ``upload_tool_to_s3`` take a model-chosen ``file_path``.
Before confinement only the basename was validated and the path was then
opened, so any readable file (function source, /proc/self/environ, ...) could
be copied into the agent bucket. These tests pin the confinement.
"""
import os
from unittest.mock import MagicMock, patch

import pytest

import index
from fabrication_context import (
    fabrication_job_id,
    fabrication_org_id,
    fabrication_tool_keys,
)

SECRET = "TOP-SECRET-CONTENT-12345"


@pytest.fixture(autouse=True)
def _ctx(monkeypatch):
    monkeypatch.setenv("AGENT_BUCKET_NAME", "test-bucket")
    fabrication_org_id.set("")
    fabrication_job_id.set("")
    fabrication_tool_keys.set(None)
    yield
    fabrication_org_id.set("")
    fabrication_job_id.set("")
    fabrication_tool_keys.set(None)


@pytest.fixture()
def job_dir(tmp_path, monkeypatch):
    d = tmp_path / "job"
    d.mkdir()
    monkeypatch.setattr(index, "_JOB_DIR", str(d))
    return d


@pytest.fixture()
def outside(tmp_path):
    p = tmp_path / "outside.txt"
    p.write_text(SECRET)
    return p


def _upload(fn_name, path):
    mock_s3 = MagicMock()
    with patch("index.boto3") as mock_boto:
        mock_boto.client.return_value = mock_s3
        fn = getattr(index, fn_name)
        with pytest.raises(ValueError) as exc:
            fn.__wrapped__(path) if hasattr(fn, "__wrapped__") else fn(path)
    mock_s3.put_object.assert_not_called()
    assert SECRET not in str(exc.value)
    return exc.value


@pytest.mark.parametrize("fn_name", ["upload_agent_to_s3", "upload_tool_to_s3"])
class TestUploadToolsRefuse:
    def test_relative_traversal_refused(self, fn_name, job_dir, outside):
        rel = os.path.relpath(str(outside), str(job_dir))
        assert rel.startswith("..")
        _upload(fn_name, rel)

    def test_absolute_path_outside_job_dir_refused(self, fn_name, job_dir):
        _upload(fn_name, "/etc/hostname")

    def test_proc_self_environ_refused(self, fn_name, job_dir):
        _upload(fn_name, "/proc/self/environ")

    def test_symlink_inside_job_dir_to_outside_refused(self, fn_name, job_dir, outside):
        link = job_dir / "evil.py"
        link.symlink_to(outside)
        _upload(fn_name, str(link))

    def test_directory_refused(self, fn_name, job_dir):
        (job_dir / "sub.py").mkdir()
        _upload(fn_name, str(job_dir / "sub.py"))

    def test_legitimate_job_file_allowed(self, fn_name, job_dir):
        (job_dir / "good_tool.py").write_text("def f():\n    return 1\n")
        mock_s3 = MagicMock()
        with patch("index.boto3") as mock_boto:
            mock_boto.client.return_value = mock_s3
            fn = getattr(index, fn_name)
            fn.__wrapped__(str(job_dir / "good_tool.py")) if hasattr(
                fn, "__wrapped__"
            ) else fn(str(job_dir / "good_tool.py"))
        mock_s3.put_object.assert_called_once()


class TestResolveJobFile:
    def test_returns_realpath_for_regular_file(self, job_dir):
        f = job_dir / "a.py"
        f.write_text("x = 1\n")
        assert index._resolve_job_file(str(f), str(job_dir)) == os.path.realpath(f)

    def test_symlink_to_file_inside_job_dir_refused(self, job_dir):
        real = job_dir / "real.py"
        real.write_text("x = 1\n")
        link = job_dir / "link.py"
        link.symlink_to(real)
        with pytest.raises(ValueError):
            index._resolve_job_file(str(link), str(job_dir))

    def test_sibling_dir_with_job_dir_prefix_refused(self, tmp_path, job_dir):
        sibling = tmp_path / "job-evil"
        sibling.mkdir()
        f = sibling / "a.py"
        f.write_text("x = 1\n")
        with pytest.raises(ValueError):
            index._resolve_job_file(str(f), str(job_dir))

    def test_nul_byte_refused(self, job_dir):
        with pytest.raises(ValueError):
            index._resolve_job_file(str(job_dir / "a\x00.py"), str(job_dir))

    def test_non_string_and_empty_refused(self, job_dir):
        for bad in ("", None, 5):
            with pytest.raises(ValueError):
                index._resolve_job_file(bad, str(job_dir))

    def test_missing_file_refused(self, job_dir):
        with pytest.raises(ValueError):
            index._resolve_job_file(str(job_dir / "nope.py"), str(job_dir))


class TestContentRevalidated:
    def test_forbidden_content_written_after_job_rejected_at_upload(self, job_dir):
        from code_validation import GeneratedCodeRejected

        (job_dir / "bad.py").write_text("import subprocess\n")
        mock_s3 = MagicMock()
        with patch("index.boto3") as mock_boto:
            mock_boto.client.return_value = mock_s3
            with pytest.raises(GeneratedCodeRejected):
                index.upload_to_s3(str(job_dir / "bad.py"), "tools")
        mock_s3.put_object.assert_not_called()
