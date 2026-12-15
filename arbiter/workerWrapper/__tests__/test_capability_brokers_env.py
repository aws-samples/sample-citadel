"""CIT-826 (D20 option C): the worker hands the agent child the brokers the
credential vender resolved.

The vender answers ``{credentials, capabilityBrokers}``. The worker validates
the list and passes it in ``CITADEL_CAPABILITY_BROKERS`` (extraEnv of the agent
runner request) on both dispatch paths. The list holds an integration id, a
capability name and a function URL; no credential and no role. The worker
assumes no role, reads no integration row and adds no credential to the child.
"""

import json
import os
import sys
from unittest.mock import MagicMock, patch

import pytest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
os.environ.setdefault("AGENT_CONFIG_TABLE", "fake-table")
os.environ.setdefault("AGENT_BUCKET_NAME", "fake-bucket")
os.environ.setdefault("COMPLETION_BUS_NAME", "fake-bus")
os.environ.setdefault("CREDENTIAL_VENDER_FUNCTION", "fake-vender-fn")

import index  # noqa: E402
from worker_governance import build_subprocess_env  # noqa: E402

ENV_NAME = "CITADEL_CAPABILITY_BROKERS"
INT_ID = "0b6f2f5e-3c1a-4d7e-9a52-6d1f0c8e4a17"
URL = "https://abcdefghijklmnopqrstuvwxyz012345.lambda-url.eu-west-1.on.aws/"
GOOD = {"integrationId": INT_ID, "capability": "docparse", "url": URL}
CREDS = {"accessKeyId": "AKIA", "secretAccessKey": "SECRET", "sessionToken": "TOKEN"}


def _vender_answer(**fields):
    client = MagicMock()
    client.invoke.return_value = {
        "Payload": MagicMock(read=lambda: json.dumps(fields).encode())
    }
    return client


def _vend(answer, **kwargs):
    with patch.object(index, "_get_lambda_client", return_value=answer), \
         patch.object(index, "CREDENTIAL_VENDER_FUNCTION", "fake-vender-fn"):
        return index.get_scoped_credentials(
            "agent-1", {"integrations": [INT_ID]}, org_id="org-a", **kwargs
        )


class TestVendAnswer:
    def test_the_brokers_of_the_answer_are_copied_into_the_sink(self):
        sink = []
        creds = _vend(_vender_answer(credentials=CREDS, capabilityBrokers=[GOOD]),
                      brokers_sink=sink)
        assert creds == CREDS
        assert sink == [GOOD]

    def test_without_a_sink_the_answer_is_what_it_was(self):
        assert _vend(_vender_answer(credentials=CREDS, capabilityBrokers=[GOOD])) == CREDS

    def test_the_sink_holds_only_the_three_fields_of_an_entry(self):
        sink = []
        extra = dict(GOOD, roleArn="arn:aws:iam::1:role/x", secret="s")
        _vend(_vender_answer(credentials=CREDS, capabilityBrokers=[extra]), brokers_sink=sink)
        assert sink == [GOOD]

    @pytest.mark.parametrize("entry", [
        None, "x", [], {},
        dict(GOOD, integrationId="agent-1"),
        dict(GOOD, integrationId=INT_ID.upper()),
        dict(GOOD, capability="Docparse"),
        dict(GOOD, capability=7),
        dict(GOOD, url="https://example.com/"),
        dict(GOOD, url=URL + "path"),
        dict(GOOD, url=None),
    ])
    def test_a_malformed_entry_is_dropped(self, entry):
        sink = []
        _vend(_vender_answer(credentials=CREDS, capabilityBrokers=[entry, GOOD]),
              brokers_sink=sink)
        assert sink == [GOOD]

    @pytest.mark.parametrize("value", [None, "x", 7, {"a": 1}])
    def test_an_answer_whose_list_is_not_a_list_gives_an_empty_sink(self, value):
        sink = []
        _vend(_vender_answer(credentials=CREDS, capabilityBrokers=value), brokers_sink=sink)
        assert sink == []

    def test_a_refused_vend_leaves_the_sink_empty_and_still_raises(self):
        import credential_guard as cg
        sink = []
        with pytest.raises(cg.CredentialRefusal):
            _vend(_vender_answer(credentials=None, error="Vend refused", capabilityBrokers=[GOOD]),
                  brokers_sink=sink)
        assert sink == []


class TestBuildSubprocessEnv:
    def test_the_brokers_are_serialised_into_the_environment_variable(self):
        env = build_subprocess_env({}, capability_brokers=[GOOD])
        assert json.loads(env[ENV_NAME]) == [GOOD]

    @pytest.mark.parametrize("value", [None, []])
    def test_no_brokers_no_variable(self, value):
        assert ENV_NAME not in build_subprocess_env({}, capability_brokers=value)
        assert ENV_NAME not in build_subprocess_env({})

    def test_the_variable_holds_no_credential_and_no_role(self):
        text = build_subprocess_env({}, capability_brokers=[GOOD])[ENV_NAME]
        for needle in ("AKIA", "SECRET", "TOKEN", "arn:aws:iam", "role/"):
            assert needle not in text


def _brokers_vend(brokers):
    def fake(agent_name, required_permissions, app_id=None, org_id=None, brokers_sink=None,
             ledger_broker=False, ledger_sink=None):
        if brokers_sink is not None:
            brokers_sink.extend(brokers)
        return dict(CREDS)
    return fake


class TestSupervisorPath:
    def _run(self, brokers):
        event = {
            "orchestration_id": "orch-1", "agent_use_id": "use-1",
            "agent_input": {"x": 1}, "node": "agent1", "orgId": "org-a",
        }
        cfg = {
            "config": json.dumps({
                "tools": [], "filename": "agent.zip", "description": "d",
                "requiredPermissions": {"integrations": [INT_ID]},
            }),
            "orgId": "org-a",
        }
        with patch.object(index, "load_config_from_dynamodb", return_value=cfg), \
             patch.object(index, "load_file_from_s3_into_tmp"), \
             patch.object(index, "get_scoped_credentials", side_effect=_brokers_vend(brokers)), \
             patch.object(index, "run_agent_in_subprocess", return_value="ok") as run, \
             patch.object(index, "post_task_complete"), \
             patch.object(index, "TOOLS_CONFIG_TABLE", None):
            index.process_event(event, {})
        return run.call_args

    def test_the_brokers_reach_the_child_environment(self):
        call = self._run([GOOD])
        extra_env = call.args[2]
        assert json.loads(extra_env[ENV_NAME]) == [GOOD]
        assert call.args[1] == CREDS  # the child's session is the vended one, nothing more

    def test_no_brokers_no_variable(self):
        call = self._run([])
        assert ENV_NAME not in (call.args[2] or {})


class TestWorkflowNodePath:
    def _run(self, brokers):
        msg = {
            "message_type": "workflow_node", "execution_id": "exec-1", "node_id": "n0",
            "workflow_id": "wf-1", "agent_id": "agent-A",
            "input": {"taskDetails": "go"}, "configuration": {},
        }
        cfg = {"config": {"filename": "agent.py", "description": "d",
                          "requiredPermissions": {"integrations": [INT_ID]}},
               "agentId": "agent-A", "orgId": "org-a"}
        mock_events = MagicMock()
        mock_events.put_events.return_value = {"FailedEntryCount": 0}
        env = {"AGENT_CONFIG_TABLE": "t", "AGENT_BUCKET_NAME": "b", "COMPLETION_BUS_NAME": "bus"}
        with patch.dict("os.environ", env):
            with patch("boto3.resource"), patch("boto3.client", return_value=mock_events):
                sys.modules.pop("index", None)
                import index as fresh
                with patch.object(fresh, "load_config_from_dynamodb", return_value=cfg), \
                     patch.object(fresh, "get_scoped_credentials", side_effect=_brokers_vend(brokers)), \
                     patch.object(fresh, "load_file_from_s3_into_tmp"), \
                     patch.object(fresh, "_resolve_execution_org_id", return_value="org-a"), \
                     patch.object(fresh, "_prepare_governance_snapshot", return_value=None), \
                     patch.object(fresh, "run_agent_in_subprocess", return_value="done") as run:
                    fresh.process_event(msg, {})
        return run.call_args

    def test_the_brokers_reach_the_child_environment(self):
        call = self._run([GOOD])
        extra_env = call.args[2] if len(call.args) > 2 else call.kwargs["extra_env"]
        assert json.loads(extra_env[ENV_NAME]) == [GOOD]

    def test_no_brokers_no_variable(self):
        call = self._run([])
        extra_env = call.args[2] if len(call.args) > 2 else call.kwargs["extra_env"]
        assert ENV_NAME not in extra_env


def test_the_worker_and_the_helper_agree_on_the_variable_name():
    from common import capabilities
    import worker_governance
    assert worker_governance.CAPABILITY_BROKERS_ENV == capabilities._BROKERS_ENV == ENV_NAME
