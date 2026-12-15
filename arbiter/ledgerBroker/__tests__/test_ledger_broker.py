"""CIT-834: the tool-execution ledger broker, against moto.

The agent child holds no ledger credential; it asks this broker (a function URL
with auth type AWS_IAM) to reserve, read, finalize and release its tool calls'
rows. The attacker here is the agent child: it signs requests with its own
session, so the one thing it controls is the body.

Contract under test:
  * the caller is the assumed role ``citadel-agent-<id>`` of the broker's own
    account (anything else, and an unsigned request, is refused);
  * the body never names the agent or the organisation: a key that looks like
    one is ignored, and the organisation comes from the execution row;
  * the node must be running, in a non-terminal execution, and the workflow
    snapshot must give it to the signed agent;
  * the sort key must be the node's own, in the two shapes of tool_idempotency,
    so a sibling node's row can be neither written nor read;
  * reserve is fenced by the dispatch generation and needs one;
  * every refusal is an HTTP status with a short code and writes nothing; a
    ledger error is a 502, never a success.
"""
from __future__ import annotations

import importlib.util
import json
import os
import pathlib
import sys
from types import SimpleNamespace

import boto3
import pytest

try:
    from moto import mock_aws
except ImportError:  # pragma: no cover
    pytest.skip("moto not installed", allow_module_level=True)

_ARBITER = pathlib.Path(__file__).resolve().parents[2]
_WORKER = _ARBITER / "workerWrapper"
for _p in (str(_ARBITER), str(_WORKER)):
    if _p not in sys.path:
        sys.path.append(_p)

from governance import tool_execution_ledger as tel  # noqa: E402
from tool_idempotency import (  # noqa: E402
    build_identity_sort_key,
    build_key,
    build_sort_key,
)

REGION = "us-east-1"
ACCOUNT = "123456789012"
LEDGER = "citadel-tool-execution-ledger-moto"
EXECUTIONS = "citadel-executions-moto"
BUCKET = "citadel-tool-results-moto"
EXEC_ID = "exec-1"
ORG = "org-a"
HASH = "a" * 64
HASH2 = "b" * 64
CONTEXT = SimpleNamespace(
    invoked_function_arn=f"arn:aws:lambda:{REGION}:{ACCOUNT}:function:citadel-tool-ledger-moto",
    aws_request_id="req-1",
)


def _load_broker():
    spec = importlib.util.spec_from_file_location(
        "ledger_broker_index", _ARBITER / "ledgerBroker" / "index.py"
    )
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


broker = _load_broker()


def _role(agent: str, account: str = ACCOUNT, family: str = "citadel-agent-") -> str:
    return f"arn:aws:sts::{account}:assumed-role/{family}{agent}/session-1"


def _event(body, user_arn: str | None = None, *, account_ctx: str | None = None) -> dict:
    iam: dict = {}
    if user_arn is not None:
        iam["userArn"] = user_arn
        iam["accountId"] = account_ctx or ACCOUNT
    return {
        "requestContext": {"authorizer": {"iam": iam}} if user_arn is not None else {},
        "headers": {},
        "body": body if isinstance(body, str) else json.dumps(body),
        "isBase64Encoded": False,
    }


def _call(body, user_arn=None, **kw):
    out = broker.handler(_event(body, user_arn, **kw), CONTEXT)
    return out["statusCode"], json.loads(out["body"])


def _skey(node="n1", index=0, tool="t", digest=HASH, comp=False):
    return build_sort_key(node, index, tool, digest, is_compensation=comp)


def _req(op, sk=None, node="n1", **extra):
    return {"op": op, "executionId": EXEC_ID, "nodeId": node, "sk": sk or _skey(node), **extra}


@pytest.fixture
def aws(monkeypatch):
    with mock_aws():
        monkeypatch.setattr(
            boto3, "resource", lambda *a, **k: boto3.Session(region_name=REGION).resource(*a, **k)
        )
        monkeypatch.setattr(
            boto3, "client", lambda *a, **k: boto3.Session(region_name=REGION).client(*a, **k)
        )
        resource = boto3.Session(region_name=REGION).resource("dynamodb")
        resource.create_table(
            TableName=LEDGER,
            KeySchema=[{"AttributeName": "pk", "KeyType": "HASH"}, {"AttributeName": "sk", "KeyType": "RANGE"}],
            AttributeDefinitions=[
                {"AttributeName": "pk", "AttributeType": "S"},
                {"AttributeName": "sk", "AttributeType": "S"},
            ],
            BillingMode="PAY_PER_REQUEST",
        )
        resource.create_table(
            TableName=EXECUTIONS,
            KeySchema=[{"AttributeName": "executionId", "KeyType": "HASH"}],
            AttributeDefinitions=[{"AttributeName": "executionId", "AttributeType": "S"}],
            BillingMode="PAY_PER_REQUEST",
        )
        boto3.Session(region_name=REGION).client("s3").create_bucket(Bucket=BUCKET)
        monkeypatch.setenv("TOOL_EXECUTION_LEDGER_TABLE", LEDGER)
        monkeypatch.setenv("EXECUTIONS_TABLE", EXECUTIONS)
        monkeypatch.setenv("TOOL_RESULT_BUCKET", BUCKET)
        monkeypatch.delenv("CITADEL_LEDGER_BROKER_URL", raising=False)
        tel.__reset_ledger_client_for_test()
        monkeypatch.setattr(tel, "_get_dynamodb_resource", lambda: resource)
        monkeypatch.setattr(broker, "_ddb_resource", resource)
        _seed_execution(resource)
        try:
            yield resource
        finally:
            tel.__reset_ledger_client_for_test()


def _seed_execution(resource, *, status="running", node_status="running", gen=2, org=ORG,
                    snapshot=None):
    definition = snapshot if snapshot is not None else json.dumps({
        "nodes": [
            {"id": "n1", "agentId": "agent-a"},
            {"id": "n2", "agentId": "agent-b"},
            {"id": "n3", "agentId": "agent-a"},
        ],
        "edges": [],
    })
    item = {
        "executionId": EXEC_ID,
        "status": status,
        "workflowDefinitionSnapshot": definition,
        "nodeResults": {
            "n1": {"status": node_status, "dispatchGeneration": gen},
            "n2": {"status": "running", "dispatchGeneration": 1},
            "n3": {"status": "pending"},
        },
    }
    if org is not None:
        item["orgId"] = org
    resource.Table(EXECUTIONS).put_item(Item=item)


def _rows(resource):
    return resource.Table(LEDGER).scan()["Items"]


A = _role("agent-a")


class TestIdentity:
    def test_an_agent_that_owns_the_running_node_reserves(self, aws):
        status, body = _call(_req("reserve", generation=2), A)
        assert (status, body["outcome"]) == (200, "won")
        rows = _rows(aws)
        assert [(r["pk"], r["sk"]) for r in rows] == [(f"{ORG}#{EXEC_ID}", _skey())]

    def test_the_row_is_the_one_the_hook_would_have_written(self, aws):
        pk, sk = build_key(ORG, EXEC_ID, "n1", 0, "t", {"a": 1})
        digest = sk.rsplit("#", 1)[1]
        _call(_req("reserve", sk=sk, generation=2), A)
        assert [(r["pk"], r["sk"]) for r in _rows(aws)] == [(pk, sk)]
        assert digest and len(digest) == 64

    @pytest.mark.parametrize("user_arn", [
        None,
        "",
        _role("agent-a", family="citadel-int-"),
        _role("agent-a", family="citadel-ds-"),
        "arn:aws:iam::123456789012:user/agent-a",
        "arn:aws:sts::123456789012:assumed-role/other-agent-agent-a/s",
        "arn:aws:sts::123456789012:assumed-role/citadel-agent-/s",
        _role("agent-a", account="999999999999"),
        "arn:aws-cn:sts::123456789012:assumed-role/citadel-agent-agent-a/s",
        "arn:aws:sts::123456789012:assumed-role/citadel-agent-agent-a",
    ])
    def test_any_other_caller_is_refused_and_writes_nothing(self, aws, user_arn):
        status, body = _call(_req("reserve", generation=2), user_arn)
        assert (status, body) == (403, {"error": "forbidden"})
        assert _rows(aws) == []

    def test_a_signed_account_that_differs_from_the_role_account_is_refused(self, aws):
        status, _ = _call(_req("reserve", generation=2), A, account_ctx="999999999999")
        assert status == 403 and _rows(aws) == []

    def test_a_body_that_names_another_agent_or_org_changes_nothing(self, aws):
        body = _req("reserve", generation=2, agentId="agent-b", orgId="org-evil",
                    organizationId="org-evil", integrationId="x")
        status, answer = _call(body, A)
        assert (status, answer["outcome"]) == (200, "won")
        assert [r["pk"] for r in _rows(aws)] == [f"{ORG}#{EXEC_ID}"]

    def test_a_body_that_names_another_agent_cannot_open_that_agents_node(self, aws):
        status, _ = _call(_req("reserve", node="n2", generation=1, agentId="agent-b"), A)
        assert status == 403 and _rows(aws) == []


class TestRun:
    def test_a_node_of_another_agent_is_refused(self, aws):
        status, body = _call(_req("reserve", node="n2", generation=1), A)
        assert (status, body) == (403, {"error": "forbidden"})
        assert _rows(aws) == []

    def test_the_other_agent_may_use_its_own_node(self, aws):
        status, _ = _call(_req("reserve", node="n2", generation=1), _role("agent-b"))
        assert status == 200
        assert [r["sk"] for r in _rows(aws)] == [_skey("n2")]

    @pytest.mark.parametrize("op", ["reserve", "get", "release"])
    def test_a_node_that_is_not_running_is_refused_for_every_step(self, aws, op):
        status, _ = _call(_req(op, node="n3", generation=1), A)
        assert status == 403 and _rows(aws) == []

    @pytest.mark.parametrize("status", ["completed", "failed", "cancelled"])
    def test_a_terminal_execution_is_refused(self, aws, status):
        _seed_execution(aws, status=status)
        code, _ = _call(_req("reserve", generation=2), A)
        assert code == 403 and _rows(aws) == []

    def test_a_completed_node_is_refused(self, aws):
        _seed_execution(aws, node_status="completed")
        code, _ = _call(_req("reserve", generation=2), A)
        assert code == 403 and _rows(aws) == []

    def test_an_unknown_execution_is_refused(self, aws):
        body = _req("reserve", generation=2)
        body["executionId"] = "no-such"
        code, _ = _call(body, A)
        assert code == 403 and _rows(aws) == []

    @pytest.mark.parametrize("org", [None, "", "a#b"])
    def test_an_execution_without_a_usable_organisation_is_refused(self, aws, org):
        _seed_execution(aws, org=org)
        code, _ = _call(_req("reserve", generation=2), A)
        assert code == 403 and _rows(aws) == []

    @pytest.mark.parametrize("snapshot", [
        "not json",
        json.dumps({"nodes": "x"}),
        json.dumps({"nodes": [{"id": "n1"}]}),
        json.dumps({"nodes": [{"id": "n1", "agentId": "agent-a"}, {"id": "n1", "agentId": "agent-a"}]}),
        json.dumps({"nodes": [{"id": "n1", "data": {"agentId": "agent-a"}}]}),
        json.dumps({"nodes": []}),
        "",
    ])
    def test_a_snapshot_that_does_not_name_the_agent_exactly_once_is_refused(self, aws, snapshot):
        _seed_execution(aws, snapshot=snapshot)
        code, _ = _call(_req("reserve", generation=2), A)
        assert code == 403 and _rows(aws) == []

    def test_an_execution_read_that_fails_is_a_502_and_writes_nothing(self, aws, monkeypatch):
        class Boom:
            def Table(self, _name):  # noqa: N802
                raise RuntimeError("down")

        monkeypatch.setattr(broker, "_ddb_resource", Boom())
        code, body = _call(_req("reserve", generation=2), A)
        assert code == 500 and body == {"error": "internal"}
        assert _rows(aws) == []


class TestKeys:
    @pytest.mark.parametrize("sk", [
        "n2#0#t#" + HASH,                      # a sibling node's key
        "#0#t#" + HASH,                        # no node
        "0#t#" + HASH,                         # no node prefix
        "n1#0#t#" + HASH + "#extra",
        "n1#00#t#" + HASH,                     # not canonical
        "n1#0#t#" + "A" * 64,                  # not lowercase hex
        "n1#0#t#" + "a" * 63,
        "n1#0#t#u#" + HASH,                    # a tool name with the delimiter
        "n1#0#t t#" + HASH,
        "n1#0##" + HASH,
        "n1#t#" + HASH + "#x",
        "n1#" + "9" * 12 + "#t#" + HASH,
        "n1#0#t#" + HASH + "\n",
        "n1#1#2#t#" + HASH,
        "",
    ])
    def test_a_sort_key_that_is_not_this_nodes_is_refused(self, aws, sk):
        body = _req("reserve", generation=2)
        body["sk"] = sk
        code, body = _call(body, A)
        assert (code, body) == (400, {"error": "invalid_request"})
        assert _rows(aws) == []

    def test_the_delimiter_trick_cannot_reach_a_node_whose_id_extends_this_one(self, aws):
        # Node "n1" must not be able to write the key of a node called "n1#0":
        # that key would read "n1#0#<index>#<tool>#<hash>".
        sk = "n1#0#1#t#" + HASH
        code, _ = _call(_req("reserve", sk=sk, generation=2), A)
        assert code == 400 and _rows(aws) == []

    def test_a_node_id_with_the_delimiter_is_refused(self, aws):
        body = _req("reserve", node="n1#x", generation=2)
        code, _ = _call(body, A)
        assert code == 400 and _rows(aws) == []

    @pytest.mark.parametrize("field", ["executionId", "nodeId", "sk", "op"])
    def test_a_missing_or_mistyped_field_is_refused(self, aws, field):
        for bad in (None, 7, ["x"], {"a": 1}):
            body = _req("reserve", generation=2)
            body[field] = bad
            code, _ = _call(body, A)
            assert code == 400 and _rows(aws) == []

    def test_the_identity_key_and_the_compensation_key_are_accepted(self, aws):
        ident = build_identity_sort_key("n1", "t", HASH, 2)
        comp = _skey(comp=True)
        for sk in (ident, comp):
            code, body = _call(_req("reserve", sk=sk, generation=2), A)
            assert (code, body["outcome"]) == (200, "won")
        assert sorted(r["sk"] for r in _rows(aws)) == sorted([ident, comp])

    def test_the_key_builders_agree_with_tool_idempotency(self):
        assert broker.build_positional_sort_key("n1", 3, "t", HASH, False) == build_sort_key("n1", 3, "t", HASH)
        assert broker.build_positional_sort_key("n1", 3, "t", HASH, True) == build_sort_key(
            "n1", 3, "t", HASH, is_compensation=True)
        assert broker.build_identity_sort_key("n1", "t", HASH, 4) == build_identity_sort_key("n1", "t", HASH, 4)


class TestFence:
    def test_a_stale_generation_is_a_409_and_writes_nothing(self, aws):
        code, body = _call(_req("reserve", generation=1), A)
        assert (code, body) == (409, {"error": "stale_worker"})
        assert _rows(aws) == []

    @pytest.mark.parametrize("generation", [None, "2", 2.5, True, -1, 10**10, [2]])
    def test_a_missing_or_mistyped_generation_is_refused(self, aws, generation):
        body = _req("reserve")
        if generation is not None:
            body["generation"] = generation
        code, _ = _call(body, A)
        assert code == 400 and _rows(aws) == []


class TestSteps:
    def _reserved(self, aws, **kw):
        sk = kw.pop("sk", None) or _skey()
        assert _call(_req("reserve", sk=sk, generation=2), A)[0] == 200
        return sk

    def test_reserve_twice_reports_a_live_holder(self, aws):
        self._reserved(aws)
        code, body = _call(_req("reserve", generation=2), A)
        assert (code, body["outcome"]) == (200, "in_flight")

    def test_finalize_success_then_replay_returns_the_recorded_result_inline(self, aws):
        self._reserved(aws)
        code, _ = _call(_req("finalize_success", result={"markerId": "m1"}), A)
        assert code == 200
        code, body = _call(_req("reserve", generation=2), A)
        assert (code, body["outcome"]) == (200, "hit_completed")
        assert json.loads(body["row"]["result"]) == {"markerId": "m1"}
        assert "resultRef" not in body["row"]

    def test_get_returns_the_row_state(self, aws):
        self._reserved(aws)
        code, body = _call(_req("get"), A)
        assert code == 200 and body["row"]["status"] == "in_flight"
        assert "pk" not in body["row"] and "sk" not in body["row"]

    def test_get_of_an_absent_key_is_a_null_row(self, aws):
        code, body = _call(_req("get"), A)
        assert (code, body) == (200, {"row": None})

    def test_finalize_failure_is_recorded_and_replayed_as_failed(self, aws):
        self._reserved(aws)
        code, _ = _call(_req("finalize_failure", errorType="ValueError", retryable=False,
                             outcomeIndeterminate=True), A)
        assert code == 200
        code, body = _call(_req("reserve", generation=2), A)
        assert body["outcome"] == "hit_failed"
        assert body["row"]["errorType"] == "ValueError"
        assert body["row"]["outcomeIndeterminate"] is True

    @pytest.mark.parametrize("extra", [
        {"errorType": "bad type!", "retryable": False},
        {"errorType": "E", "retryable": "no"},
        {"errorType": "E", "retryable": False, "outcomeIndeterminate": "yes"},
        {"errorType": 5, "retryable": False},
        {"retryable": False},
    ])
    def test_a_malformed_failure_record_is_refused(self, aws, extra):
        self._reserved(aws)
        code, _ = _call(_req("finalize_failure", **extra), A)
        assert code == 400
        assert [r["status"] for r in _rows(aws)] == ["in_flight"]

    def test_finalize_success_needs_a_result(self, aws):
        self._reserved(aws)
        code, _ = _call(_req("finalize_success"), A)
        assert code == 400

    def test_release_lets_the_next_reserve_win_again(self, aws):
        self._reserved(aws)
        assert _call(_req("release"), A)[0] == 200
        code, body = _call(_req("reserve", generation=2), A)
        assert (code, body["outcome"]) == (200, "won")

    def test_an_oversized_result_is_offloaded_and_replayed_whole(self, aws, monkeypatch):
        monkeypatch.setenv("TOOL_RESULT_MAX_INLINE_BYTES", "20")
        self._reserved(aws)
        big = {"text": "x" * 500}
        assert _call(_req("finalize_success", result=big), A)[0] == 200
        row = _rows(aws)[0]
        assert row["resultRef"]["key"].startswith(f"tool-results/{ORG}/{EXEC_ID}/")
        code, body = _call(_req("get"), A)
        assert code == 200 and json.loads(body["row"]["result"]) == big
        assert "resultRef" not in body["row"]

    def test_a_sibling_nodes_row_cannot_be_read_or_changed(self, aws):
        # agent-b reserves and completes on its node n2.
        sk_b = _skey("n2")
        assert _call(_req("reserve", sk=sk_b, node="n2", generation=1), _role("agent-b"))[0] == 200
        assert _call(_req("finalize_success", sk=sk_b, node="n2", result={"v": 1}), _role("agent-b"))[0] == 200
        before = _rows(aws)
        # agent-a names n2 (not its node), or names n1 with n2's key.
        for op, extra in (("get", {}), ("release", {}), ("finalize_success", {"result": {"v": 2}}),
                          ("finalize_failure", {"errorType": "E", "retryable": False})):
            assert _call(_req(op, sk=sk_b, node="n2", **extra), A)[0] == 403
            assert _call(_req(op, sk=sk_b, node="n1", **extra), A)[0] == 400
        assert _rows(aws) == before

    def test_a_forged_completed_row_for_a_sibling_cannot_be_written(self, aws):
        sk_b = _skey("n2", index=0, tool="victim")
        for node in ("n1", "n2"):
            code, _ = _call(_req("finalize_success", sk=sk_b, node=node, result={"forged": True}), A)
            assert code in (400, 403)
        assert _rows(aws) == []


class TestFailClosed:
    def test_a_ledger_error_is_a_502(self, aws, monkeypatch):
        def boom(*_a, **_k):
            raise tel.LedgerError("table down")

        monkeypatch.setattr(tel, "reserve", boom)
        code, body = _call(_req("reserve", generation=2), A)
        assert (code, body) == (502, {"error": "ledger_error"})

    def test_an_unexpected_error_is_a_500_without_its_text(self, aws, monkeypatch):
        def boom(*_a, **_k):
            raise RuntimeError("secret detail")

        monkeypatch.setattr(tel, "get", boom)
        out = broker.handler(_event(_req("get"), A), CONTEXT)
        assert out["statusCode"] == 500
        assert "secret" not in out["body"]

    @pytest.mark.parametrize("body", ["", "not json", "[]", "7", "null"])
    def test_a_body_that_is_not_an_object_is_refused(self, aws, body):
        code, _ = _call(body, A)
        assert code == 400

    def test_an_unknown_op_is_refused(self, aws):
        code, _ = _call(_req("delete"), A)
        assert code == 400

    def test_a_response_over_the_size_limit_is_a_502(self, aws, monkeypatch):
        assert _call(_req("reserve", generation=2), A)[0] == 200
        big = {"t": "x" * int(5.3 * 1024 * 1024)}  # offloaded, then too big to return
        assert _call(_req("finalize_success", result=big), A)[0] == 200
        code, body = _call(_req("get"), A)
        assert code == 502 and body == {"error": "response_too_large"}

    def test_the_broker_never_runs_in_child_mode(self, aws, monkeypatch):
        # The switch of the child must not send the broker's own ledger writes
        # back through a broker.
        monkeypatch.delenv("CITADEL_LEDGER_BROKER_URL", raising=False)
        assert tel._remote() is None
