"""An agent-creation request that carries integrationBindings stores the agent
with those integration ids in requiredPermissions (CIT-831).

fabricator-request-resolver.ts checks each ticked integration against the
caller's organisation and sends them as agent_input.integrationBindings; this
pins the other half: the agent the Fabricator registers declares them, so the
capability broker (which reads the agent's own record) accepts the call.
"""
import os
import sys
from unittest.mock import patch

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

os.environ.setdefault("TOOL_CONFIG_TABLE", "fake-tool-table")
os.environ.setdefault("AGENT_CONFIG_TABLE", "fake-agent-table")
os.environ.setdefault("AGENT_BUCKET_NAME", "fake-bucket")
os.environ.setdefault("COMPLETION_BUS_NAME", "fake-bus")
os.environ.setdefault("WORKER_QUEUE_URL", "https://sqs.fake/queue")

import index

INTEGRATION_ID = "5dc3b769-4838-46e2-92e1-207bfadd10c4"


def _event(bindings=None):
    agent_input = {"taskDetails": "Create an agent that reads a document"}
    if bindings is not None:
        agent_input["integrationBindings"] = bindings
    return {
        "orchestration_id": "sess-1",
        "agent_use_id": "DocAgent",
        "node": "fabricator",
        "agent_input": agent_input,
        "agent_index": 0,
        "total_agents": 1,
        "org_id": "org-test",
    }


def _registered_permissions(bindings):
    """Run process_event for an agent and return the required_permissions the
    registration closure passes to store_agent_config_registry."""
    captured = {}

    def fake_create_agent_fabricator(complete_task, store_agent_tool=None, **_kw):
        def run(_task_text):
            # The closure is wrapped by @tool; call the wrapped function.
            fn = getattr(store_agent_tool, "__wrapped__", None) or store_agent_tool
            fn(
                file_name="f.py",
                agent_id="DocAgent",
                llm_tool_schema={},
                agent_description="d",
            )
            return "ok"

        return run

    def fake_store(**kwargs):
        captured.update(kwargs)
        return True

    with patch.object(index, "check_design_assessment"), \
            patch.object(index, "create_agent_fabricator", fake_create_agent_fabricator), \
            patch.object(index, "store_agent_config_registry", fake_store), \
            patch.object(index, "_write_fabrication_status"), \
            patch.object(index, "publish_intake_progress"), \
            patch.object(index, "publish_fabrication_event"):
        index.process_event(_event(bindings), {}, request_type="agent-creation")
    return captured.get("required_permissions")


def test_ticked_integration_is_declared_on_the_registered_agent():
    perms = _registered_permissions(
        [{"integrationId": INTEGRATION_ID, "integrationType": "AWS_LAMBDA"}]
    )
    assert perms is not None
    assert perms["integrations"] == [INTEGRATION_ID]


def test_no_bindings_leave_the_integrations_list_empty():
    perms = _registered_permissions(None)
    assert perms is not None
    assert perms["integrations"] == []
