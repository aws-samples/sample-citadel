"""The fabricator prompts must not tell the model to write under /tmp.

``write_job_file`` accepts a plain file name and returns the path it wrote
inside the per-job private directory. The prompts have to point the model at
that returned path (or a plain file name), never at a hard-coded /tmp path,
which ``write_job_file`` refuses and the upload tools would not find.
"""
import os
import sys

import pytest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

os.environ.setdefault("TOOL_CONFIG_TABLE", "fake-tool-table")
os.environ.setdefault("AGENT_CONFIG_TABLE", "fake-agent-table")
os.environ.setdefault("AGENT_BUCKET_NAME", "fake-bucket")
os.environ.setdefault("COMPLETION_BUS_NAME", "fake-bus")
os.environ.setdefault("WORKER_QUEUE_URL", "https://sqs.fake/queue")

import index  # noqa: E402


@pytest.fixture(params=["tool", "agent"])
def prompt(request):
    if request.param == "tool":
        return index.get_tool_fabricator_prompt()
    return index.get_agent_fabricator_prompt("org-1")


class TestPromptsPointAtTheJobDirectory:
    def test_prompt_never_names_a_tmp_path(self, prompt):
        assert "/tmp" not in prompt

    def test_prompt_tells_the_model_to_use_the_path_write_job_file_returns(self, prompt):
        assert "path returned by write_job_file" in prompt

    def test_prompt_does_not_tell_the_model_to_save_to_a_tmp_file(self, prompt):
        assert "save it to /tmp/" not in prompt
        assert "save the agent code to /tmp/" not in prompt

    def test_tool_prompt_registry_step_uses_the_plain_file_name(self):
        prompt = index.get_tool_fabricator_prompt()

        assert 'file_name="validate_email.py"' in prompt
        assert 'file_name: "[tool_name].py"' in prompt

    def test_agent_prompt_registry_step_uses_the_plain_file_name(self):
        prompt = index.get_agent_fabricator_prompt("org-1")

        assert 'file_name: "[agent_name].py"' in prompt
