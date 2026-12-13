"""The per-invocation work directory must never outlive the invocation (CIT-795).

The handler writes the document markdown, DOT sources, SVGs and the PDF
under a temp directory. On a warm Lambda container /tmp is shared across
invocations and capped, so a leaked directory per call eventually fills it
and PDF export fails for every tenant on that container.

No AWS call: ``s3`` and ``run_pandoc_with_timeout`` are stubbed.
"""
import os
import subprocess
import sys
import tempfile
import unittest.mock as mock

import pytest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

import lambda_handler

EVENT = {
    "Records": [{
        "s3": {
            "bucket": {"name": "test-bucket"},
            "object": {"key": "doc.md"},
        }
    }]
}


@pytest.fixture
def scratch(tmp_path, monkeypatch):
    """Point tempfile at an empty directory that the test can inspect."""
    root = tmp_path / "tmproot"
    root.mkdir()
    monkeypatch.setattr(tempfile, "tempdir", str(root))
    return root


@pytest.fixture
def s3_stub():
    with mock.patch("lambda_handler.s3") as stub:
        stub.get_object.return_value = {
            "Body": mock.MagicMock(read=lambda: b"# Title\n\nbody\n")
        }
        yield stub


def _write_pdf(cmd, env, context=None):
    """Stand-in for pandoc: write output.pdf next to input.md."""
    pdf_path = None
    for arg in cmd:
        if isinstance(arg, str) and arg.endswith("output.pdf"):
            pdf_path = arg.split("=", 1)[-1]
    if pdf_path is None:
        raise AssertionError("pandoc command has no output.pdf path")
    with open(pdf_path, "wb") as f:
        f.write(b"%PDF-stub")
    return subprocess.CompletedProcess(args=cmd, returncode=0, stdout="", stderr="")


class TestTmpDirCleanup:
    def test_success_path_removes_work_directory(self, scratch, s3_stub):
        with mock.patch("lambda_handler.run_pandoc_with_timeout", side_effect=_write_pdf):
            result = lambda_handler.handler(EVENT, None)

        assert result["statusCode"] == 200
        s3_stub.put_object.assert_called_once()
        assert list(scratch.iterdir()) == []

    def test_pandoc_called_process_error_removes_directory_and_propagates(self, scratch, s3_stub):
        err = subprocess.CalledProcessError(1, ["pandoc"], stderr="boom")
        with mock.patch("lambda_handler.run_pandoc_with_timeout", side_effect=err):
            with pytest.raises(subprocess.CalledProcessError):
                lambda_handler.handler(EVENT, None)

        assert list(scratch.iterdir()) == []

    def test_pandoc_timeout_removes_directory_and_propagates(self, scratch, s3_stub):
        err = lambda_handler.PdfGenerationTimeoutError("pandoc timed out")
        with mock.patch("lambda_handler.run_pandoc_with_timeout", side_effect=err):
            with pytest.raises(lambda_handler.PdfGenerationTimeoutError):
                lambda_handler.handler(EVENT, None)

        assert list(scratch.iterdir()) == []

    def test_s3_get_object_error_removes_directory_and_propagates(self, scratch, s3_stub):
        s3_stub.get_object.side_effect = RuntimeError("NoSuchKey")
        with pytest.raises(RuntimeError):
            lambda_handler.handler(EVENT, None)

        assert list(scratch.iterdir()) == []

    def test_s3_put_object_error_removes_directory_and_propagates(self, scratch, s3_stub):
        s3_stub.put_object.side_effect = RuntimeError("AccessDenied")
        with mock.patch("lambda_handler.run_pandoc_with_timeout", side_effect=_write_pdf):
            with pytest.raises(RuntimeError):
                lambda_handler.handler(EVENT, None)

        assert list(scratch.iterdir()) == []

    def test_second_invocation_does_not_see_first_invocations_files(self, scratch, s3_stub):
        seen = []

        def spy(cmd, env, context=None):
            work_dir = os.path.dirname(
                next(a for a in cmd if isinstance(a, str) and a.endswith("input.md"))
            )
            seen.append(sorted(os.listdir(work_dir)))
            return _write_pdf(cmd, env, context)

        with mock.patch("lambda_handler.build_pandoc_command", wraps=lambda_handler.build_pandoc_command), \
             mock.patch("lambda_handler.run_pandoc_with_timeout", side_effect=spy):
            lambda_handler.handler(EVENT, None)
            lambda_handler.handler(EVENT, None)

        assert len(seen) == 2
        assert seen[0] == seen[1]
        assert list(scratch.iterdir()) == []

    def test_non_markdown_key_creates_no_directory(self, scratch, s3_stub):
        event = {"Records": [{"s3": {"bucket": {"name": "b"}, "object": {"key": "x.txt"}}}]}
        assert lambda_handler.handler(event, None)["body"] == "Skipped"
        assert list(scratch.iterdir()) == []
