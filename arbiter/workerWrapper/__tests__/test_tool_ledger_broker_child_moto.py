"""CIT-834 reproduction: a guarded tool call in an agent child has no ledger
credential.

Dev, 2026-12-15: the seeded Idempotency Smoke Workflow's node failed with
``LedgerError: ledger fenced reserve transport error ...: Unable to locate
credentials``. The idempotency hook runs in the agent child; the child's
environment is scrubbed of every ambient AWS key (``credential_guard``) and its
vended session names no ledger table, so the hook's reserve found no credentials
and the node failed before the tool ran.

This test runs the REAL async wrapper (``_IdempotentToolWrapper``) and the REAL
ledger against moto the way the production child does:

  * the child environment holds the vended session, ``CITADEL_LEDGER_BROKER_URL``
    and the run ids, and no table credential: any use of the table from the child
    raises the very ``NoCredentialsError`` of the failure;
  * the broker (``arbiter/ledgerBroker/index.py``) runs as its own "process":
    the child's switch is removed while it runs, and it alone reaches the table;
  * the call is signed (the test checks the SigV4 header) and the broker reads
    the signed role, which the test supplies as AWS would.

It fails on origin/main (no transport: the reserve raises NoCredentialsError and
the tool never runs) and passes with the broker.
"""
from __future__ import annotations

import asyncio
import importlib.util
import json
import os
import pathlib
import sys
import types
from types import SimpleNamespace

import boto3
import pytest
from botocore.exceptions import NoCredentialsError

try:
    from moto import mock_aws
except ImportError:  # pragma: no cover
    pytest.skip("moto not installed", allow_module_level=True)

_HERE_WW = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
_ARBITER = pathlib.Path(_HERE_WW).parent
if _HERE_WW not in sys.path:
    sys.path.insert(0, _HERE_WW)
if str(_ARBITER) not in sys.path:
    sys.path.append(str(_ARBITER))

import tool_idempotency_hook  # noqa: E402
from tool_idempotency import build_key  # noqa: E402
from tool_idempotency_hook import _IdempotentToolWrapper  # noqa: E402

ledger = tool_idempotency_hook.ledger

REGION = "us-east-1"
ACCOUNT = "123456789012"
LEDGER_TABLE = "citadel-tool-execution-ledger-child-moto"
EXEC_TABLE = "citadel-executions-child-moto"
URL = "https://abcdefghijklmnopqrstuvwxyz012345.lambda-url.us-east-1.on.aws/"
SWITCH = "CITADEL_LEDGER_BROKER_URL"
ORG = "orgA"
EXEC_ID = "exec1"


def _load_broker():
    spec = importlib.util.spec_from_file_location(
        "ledger_broker_child_index", _ARBITER / "ledgerBroker" / "index.py"
    )
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


broker = _load_broker()


def _install_fake_tool_result_event(monkeypatch):
    mod = types.ModuleType("strands.types._events")

    class ToolResultEvent:
        def __init__(self, tool_result):
            self.tool_result = tool_result

    mod.ToolResultEvent = ToolResultEvent
    monkeypatch.setitem(sys.modules, "strands", sys.modules.get("strands") or types.ModuleType("strands"))
    monkeypatch.setitem(sys.modules, "strands.types", sys.modules.get("strands.types") or types.ModuleType("strands.types"))
    monkeypatch.setitem(sys.modules, "strands.types._events", mod)


@pytest.fixture
def child(monkeypatch):
    with mock_aws():
        resource = boto3.Session(region_name=REGION).resource("dynamodb")
        monkeypatch.setattr(boto3, "resource", lambda *a, **k: boto3.Session(region_name=REGION).resource(*a, **k))
        monkeypatch.setattr(boto3, "client", lambda *a, **k: boto3.Session(region_name=REGION).client(*a, **k))
        resource.create_table(
            TableName=LEDGER_TABLE,
            KeySchema=[{"AttributeName": "pk", "KeyType": "HASH"}, {"AttributeName": "sk", "KeyType": "RANGE"}],
            AttributeDefinitions=[{"AttributeName": "pk", "AttributeType": "S"}, {"AttributeName": "sk", "AttributeType": "S"}],
            BillingMode="PAY_PER_REQUEST",
        )
        resource.create_table(
            TableName=EXEC_TABLE,
            KeySchema=[{"AttributeName": "executionId", "KeyType": "HASH"}],
            AttributeDefinitions=[{"AttributeName": "executionId", "AttributeType": "S"}],
            BillingMode="PAY_PER_REQUEST",
        )
        resource.Table(EXEC_TABLE).put_item(Item={
            "executionId": EXEC_ID, "orgId": ORG, "status": "running",
            "workflowDefinitionSnapshot": json.dumps({"nodes": [
                {"id": "node1", "agentId": "smoke-idempotency-agent"},
                {"id": "node2", "agentId": "other-agent"},
            ]}),
            "nodeResults": {
                "node1": {"status": "running", "dispatchGeneration": 1},
                "node2": {"status": "running", "dispatchGeneration": 1},
            },
        })
        monkeypatch.setenv("TOOL_EXECUTION_LEDGER_TABLE", LEDGER_TABLE)
        monkeypatch.setenv("EXECUTIONS_TABLE", EXEC_TABLE)
        monkeypatch.setenv("TOOL_LEDGER_POLL_TIMEOUT_SECONDS", "0.05")
        monkeypatch.setenv("TOOL_LEDGER_POLL_INTERVAL_SECONDS", "0.01")
        ledger.__reset_ledger_client_for_test()
        monkeypatch.setattr(broker, "_ddb_resource", resource)
        _install_fake_tool_result_event(monkeypatch)
        tool_idempotency_hook.drain_tool_crashes()
        tool_idempotency_hook.drain_governance_refusals()

        state = SimpleNamespace(resource=resource, signed_as=[], table_use_in_child=0, requests=[])

        def table_resource():
            if os.environ.get(SWITCH):
                # The child: no ambient credential, and the vended session names
                # no ledger table. This is the failure of the dev run.
                state.table_use_in_child += 1
                raise NoCredentialsError()
            return resource

        monkeypatch.setattr(ledger, "_get_dynamodb_resource", table_resource)

        # The child: the vended session only, the broker URL and the run ids.
        for name in list(os.environ):
            if name.startswith("AWS_") and name not in ("AWS_DEFAULT_REGION", "AWS_REGION"):
                monkeypatch.delenv(name)
        monkeypatch.setenv("AWS_ACCESS_KEY_ID", "ASIACHILDSESSION")
        monkeypatch.setenv("AWS_SECRET_ACCESS_KEY", "child-secret")
        monkeypatch.setenv("AWS_SESSION_TOKEN", "child-token")
        monkeypatch.setenv("AWS_DEFAULT_REGION", REGION)
        monkeypatch.setenv(SWITCH, URL)
        monkeypatch.setenv("CITADEL_EXECUTION_ID", EXEC_ID)
        monkeypatch.setenv("CITADEL_NODE_ID", "node1")

        def send(url, data, headers):
            """AWS verifies the signature, sets the caller, runs the function."""
            auth = headers["Authorization"]
            assert auth.startswith("AWS4-HMAC-SHA256 Credential=ASIACHILDSESSION/")
            assert "/lambda/aws4_request" in auth
            state.requests.append(json.loads(data))
            role = f"arn:aws:sts::{ACCOUNT}:assumed-role/citadel-agent-{state.signed_as[-1]}/session"
            event = {
                "requestContext": {"authorizer": {"iam": {"userArn": role, "accountId": ACCOUNT}}},
                "body": data.decode() if isinstance(data, bytes) else data,
                "isBase64Encoded": False,
            }
            context = SimpleNamespace(
                invoked_function_arn=f"arn:aws:lambda:{REGION}:{ACCOUNT}:function:citadel-tool-ledger-test",
                aws_request_id="r",
            )
            # The broker is another process: it has no child switch.
            saved = os.environ.pop(SWITCH)
            try:
                out = broker.handler(event, context)
            finally:
                os.environ[SWITCH] = saved
            return out["statusCode"], out["body"].encode()

        monkeypatch.setattr("governance.tool_ledger_client._send", send)
        state.signed_as.append("smoke-idempotency-agent")
        try:
            yield state
        finally:
            ledger.__reset_ledger_client_for_test()
            tool_idempotency_hook.drain_tool_crashes()
            tool_idempotency_hook.drain_governance_refusals()


class _Inner:
    tool_name = "smoke_write_marker"

    def __init__(self, result):
        self._result = result
        self.invocations = 0

    async def stream(self, tool_use, invocation_state, **kwargs):
        from strands.types._events import ToolResultEvent

        self.invocations += 1
        yield ToolResultEvent(self._result)


async def _drive_like_runtime(wrapper, tool_use):
    from strands.types._events import ToolResultEvent

    agen = wrapper.stream(tool_use, {})
    result = None
    try:
        async for ev in agen:
            if isinstance(ev, ToolResultEvent):
                result = ev.tool_result
                break
    finally:
        await agen.aclose()
    return result


def _wrapper(inner, node="node1", generation=1, note="x"):
    pk, sk = build_key(ORG, EXEC_ID, node, 0, "smoke_write_marker", {"note": note})
    return pk, sk, _IdempotentToolWrapper(
        inner, pk, sk, "smoke_write_marker", "ledger",
        dispatch_generation=generation, execution_id=EXEC_ID, node_id=node,
    )


def _rows(state):
    return state.resource.Table(LEDGER_TABLE).scan()["Items"]


class TestGuardedToolCallInAScrubbedChild:
    def test_the_tool_runs_once_and_its_result_is_recorded(self, child):
        recorded = {"toolUseId": "tu", "status": "success", "markerId": "m-1"}
        inner = _Inner(recorded)
        pk, sk, wrapper = _wrapper(inner)

        result = asyncio.run(_drive_like_runtime(wrapper, {"toolUseId": "tu"}))

        assert tool_idempotency_hook.drain_governance_refusals() == []
        assert inner.invocations == 1
        assert result == recorded
        rows = _rows(child)
        assert [(r["pk"], r["sk"], r["status"]) for r in rows] == [(pk, sk, "completed")]
        assert child.table_use_in_child == 0, "the child reached for the ledger table"

    def test_a_replay_returns_the_recorded_result_without_running_the_tool(self, child):
        recorded = {"toolUseId": "tu", "status": "success", "markerId": "m-1"}
        _, _, first = _wrapper(_Inner(recorded))
        asyncio.run(_drive_like_runtime(first, {"toolUseId": "tu"}))

        second_inner = _Inner({"markerId": "SHOULD-NOT-APPEAR"})
        _, _, second = _wrapper(second_inner)
        replayed = asyncio.run(_drive_like_runtime(second, {"toolUseId": "tu2"}))

        assert second_inner.invocations == 0
        assert replayed == recorded
        assert len(_rows(child)) == 1
        assert child.table_use_in_child == 0

    def test_a_stale_generation_is_fenced_before_the_tool_runs(self, child):
        inner = _Inner({"markerId": "no"})
        _, _, wrapper = _wrapper(inner, generation=0)
        asyncio.run(_drive_like_runtime(wrapper, {"toolUseId": "tu"}))
        assert inner.invocations == 0
        assert _rows(child) == []

    def test_a_hostile_child_cannot_reserve_a_sibling_nodes_key(self, child):
        # The child's env names node1, but its wrapper is built for node2, which
        # another agent owns: the broker refuses and the tool never runs.
        inner = _Inner({"markerId": "no"})
        _, _, wrapper = _wrapper(inner, node="node2")
        asyncio.run(_drive_like_runtime(wrapper, {"toolUseId": "tu"}))
        assert inner.invocations == 0
        assert _rows(child) == []
        refusals = tool_idempotency_hook.drain_governance_refusals()
        assert refusals and "403" in json.dumps(refusals)

    def test_a_child_without_a_usable_broker_url_fails_closed_and_never_uses_the_table(self, child, monkeypatch):
        monkeypatch.setenv(SWITCH, "https://example.com/")
        inner = _Inner({"markerId": "no"})
        _, _, wrapper = _wrapper(inner)
        asyncio.run(_drive_like_runtime(wrapper, {"toolUseId": "tu"}))
        assert inner.invocations == 0
        assert _rows(child) == []
        assert tool_idempotency_hook.drain_governance_refusals()
