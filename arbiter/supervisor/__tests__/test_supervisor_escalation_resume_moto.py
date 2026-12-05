"""CIT-032: supervisor ESCALATE wait-for-decision loop, against real DynamoDB (moto).

A supervisor orchestration parked on an ESCALATE decision (APPROVAL_GATE_ENABLED)
now carries a wait record on its orchestration row and resumes when the
``orchestration.resume.requested`` event delivers a human decision.

REAL (moto): the orchestration, workflow-tracking, idempotency and governance
ledger tables, every conditional write the design relies on (the fenced decision
write, the dedupe claim, the write-once ledger put), and the handler/dispatch
code between them.

STUBBED: Bedrock (``orchestrate`` is replaced where a test observes the
resumed conversation), SQS / EventBridge / CloudWatch / SNS (MagicMocks, so each
send is observable), agent-config loading, and the governance engine (it returns
a scripted decision per target agent).
"""

from __future__ import annotations

import importlib.util
import os
import pathlib
import sys
import uuid
from datetime import datetime, timedelta, timezone
from decimal import Decimal
from unittest.mock import MagicMock

import boto3
import pytest

try:
    from moto import mock_aws
except ImportError:  # pragma: no cover
    pytest.skip("moto not installed", allow_module_level=True)

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

os.environ.setdefault("ORCHESTRATION_TABLE", "fake-orchestration-table")
os.environ.setdefault("WORKER_STATE_TABLE", "fake-worker-state-table")
os.environ.setdefault("AGENT_CONFIG_TABLE", "fake-agent-config-table")
os.environ.setdefault("EVENT_BUS_NAME", "fake-bus")
os.environ.setdefault("COMPLETION_BUS_NAME", "fake-bus")
os.environ.setdefault("IDEMPOTENCY_TABLE", "citadel-idempotency-test")
os.environ.setdefault("AWS_DEFAULT_REGION", "us-east-1")

import index  # noqa: E402

from common import approval_requests as ar  # noqa: E402
from common import metrics_constants as mc  # noqa: E402

REGION = "us-east-1"
ORG = "org-1"
APP = "app-1"
ORCH_TABLE = "orch-moto"
TRACK_TABLE = "worker-state-moto"
IDEM_TABLE = "idempotency-moto"
LEDGER_TABLE = "ledger-moto"

ESC_AGENT = "agent-esc"
ESC_AGENT_2 = "agent-esc-2"
OK_AGENT = "agent-ok"

RESUME_DETAIL_TYPE = "orchestration.resume.requested"


def _agents_config():
    def agent(name):
        return {
            "name": name,
            "domain": "billing",
            "registryStatus": "APPROVED",
            "action": {"type": "sqs", "target": f"https://sqs.test/{name}"},
        }

    return {"agents": [agent(ESC_AGENT), agent(ESC_AGENT_2), agent(OK_AGENT)]}


class _World:
    """Handles to every collaborator a test wants to look at."""

    def __init__(self, ddb, monkeypatch):
        self.ddb = ddb
        self.orch = ddb.Table(ORCH_TABLE)
        self.tracking = ddb.Table(TRACK_TABLE)
        self.idem = ddb.Table(IDEM_TABLE)
        self.ledger = ddb.Table(LEDGER_TABLE)
        self.sqs = MagicMock(name="sqs")
        self.events = MagicMock(name="events")
        self.cw = MagicMock(name="cloudwatch")
        self.monkeypatch = monkeypatch
        self.agents_config = _agents_config()

    # -- observation helpers ------------------------------------------------

    def row(self, orchestration_id):
        return self.orch.get_item(
            Key={"orchestrationId": orchestration_id}, ConsistentRead=True
        ).get("Item")

    def tracking_row(self, request_id):
        return self.tracking.get_item(
            Key={"requestId": request_id}, ConsistentRead=True
        ).get("Item")

    def sent(self):
        """Parsed SQS message bodies, in send order."""
        import json

        return [
            (c.kwargs["QueueUrl"], json.loads(c.kwargs["MessageBody"]))
            for c in self.sqs.send_message.call_args_list
        ]

    def published(self, detail_type):
        import json

        out = []
        for call in self.events.put_events.call_args_list:
            for entry in call.kwargs["Entries"]:
                if entry["DetailType"] == detail_type:
                    out.append((entry, json.loads(entry["Detail"])))
        return out

    def metrics(self, name):
        """(value, unit, dimensions-dict, namespace) for every emission of ``name``."""
        out = []
        for call in self.cw.put_metric_data.call_args_list:
            for datum in call.kwargs["MetricData"]:
                if datum["MetricName"] == name:
                    dims = {d["Name"]: d["Value"] for d in datum.get("Dimensions", [])}
                    out.append(
                        (datum["Value"], datum["Unit"], dims, call.kwargs["Namespace"])
                    )
        return out

    def ledger_items(self):
        return self.ledger.scan()["Items"]


@pytest.fixture
def world(monkeypatch):
    with mock_aws():
        ddb = boto3.Session(region_name=REGION).resource("dynamodb")

        def make(name, key, status_index=False):
            definitions = [{"AttributeName": key, "AttributeType": "S"}]
            extra = {}
            if status_index:
                # Mirrors ORCHESTRATION_STATUS_INDEX in backend/lib/arbiter-stack.ts,
                # which the supervisor watchdog queries for parked orchestrations.
                definitions += [
                    {"AttributeName": "status", "AttributeType": "S"},
                    {"AttributeName": "instance", "AttributeType": "N"},
                ]
                extra["GlobalSecondaryIndexes"] = [
                    {
                        "IndexName": "status-index",
                        "KeySchema": [
                            {"AttributeName": "status", "KeyType": "HASH"},
                            {"AttributeName": "instance", "KeyType": "RANGE"},
                        ],
                        "Projection": {"ProjectionType": "KEYS_ONLY"},
                    }
                ]
            ddb.create_table(
                TableName=name,
                KeySchema=[{"AttributeName": key, "KeyType": "HASH"}],
                AttributeDefinitions=definitions,
                BillingMode="PAY_PER_REQUEST",
                **extra,
            )

        make(ORCH_TABLE, "orchestrationId", status_index=True)
        make(TRACK_TABLE, "requestId")
        make(IDEM_TABLE, "eventId")
        make(LEDGER_TABLE, "findingId")

        w = _World(ddb, monkeypatch)
        mp = monkeypatch
        mp.setattr(index, "dynamodb", ddb)
        mp.setattr(index, "ORCHESTRATION_TABLE", ORCH_TABLE)
        mp.setattr(index, "WORKER_STATE_TABLE", TRACK_TABLE)
        mp.setattr(index, "IDEMPOTENCY_TABLE", IDEM_TABLE)
        mp.setattr(index, "EVENT_BUS_NAME", "bus")
        mp.setattr(index, "sqs", w.sqs)
        mp.setattr(index, "events_client", w.events)
        mp.setattr(index, "_cloudwatch_client", w.cw)
        mp.setattr(index, "ESCALATION_TOPIC_ARN", None)
        mp.setattr(index, "_GOVERNANCE_AVAILABLE", True)
        mp.setenv("GOVERNANCE_LEDGER_TABLE", LEDGER_TABLE)
        mp.setenv("APPROVAL_GATE_ENABLED", "true")
        mp.setenv("APPROVAL_TIMEOUT_SECONDS", "3600")
        mp.delenv("ARBITER_GOVERNANCE_BYPASS", raising=False)
        mp.delenv("RELEASE_DISPATCH_ENVIRONMENT", raising=False)
        # The ledger caches its boto3 resource; point it at moto.
        mp.setattr(index._gov_pkg.ledger, "_ddb_resource", ddb)

        mp.setattr(
            index, "load_config_from_dynamodb", lambda org_id=None: w.agents_config
        )
        mp.setattr(index, "load_app_scoped_agents", lambda app_id: w.agents_config)

        state = MagicMock()
        state.authority_units = []
        state.composition_contracts = []
        state.case_law = []
        state.constitutional_layers = []
        state.enforcement_mode = "strict"
        state.effective_at = None
        mp.setattr(index, "load_governance_state", lambda **kw: state)

        decisions = {
            ESC_AGENT: index.ArbitrationDecision.ESCALATE,
            ESC_AGENT_2: index.ArbitrationDecision.ESCALATE,
            OK_AGENT: index.ArbitrationDecision.PERMIT,
        }

        class _Engine:
            def __init__(self, **kwargs):
                pass

            def evaluate(self, request):
                return index.GovernanceFinding.create(
                    workflow_id=request.workflow_id,
                    decision=decisions[request.target_agent_id],
                    requesting_agent=request.requesting_agent_id,
                    target_agent=request.target_agent_id,
                    reason=f"scripted-{request.target_agent_id}",
                    scope_evaluated="supervisor-dispatch",
                )

        mp.setattr(index, "GovernanceEngine", _Engine)
        w.decisions = decisions
        yield w


# ---------------------------------------------------------------------------
# Scenario builders
# ---------------------------------------------------------------------------


def _tool_use(agent, n=1, **tool_input):
    return {
        "toolUse": {
            "toolUseId": f"tu-{agent}-{n}",
            "name": agent,
            "input": tool_input or {"amount": n},
        }
    }


def _dispatch_round(w, *tool_uses, save=True):
    """Run one supervisor dispatch round the way ``_run_orchestration`` does."""
    orchestration = index.create_orchestration(
        conversation=[
            {"role": "user", "content": [{"text": "do the thing"}]},
            {"role": "assistant", "content": list(tool_uses)},
        ],
        org_id=ORG,
        run_id="run-1",
        callback={"type": "eventbridge"},
    )
    index.invoke_agents_from_conversation(orchestration, w.agents_config, app_id=APP)
    if save:
        index.save_orchestration(orchestration=orchestration)
    return orchestration


def _decision_event(
    orchestration_id,
    token,
    decision="approved",
    *,
    org=ORG,
    event_id=None,
    decided_by="user-1",
    reason=None,
):
    approval = {
        "decision": decision,
        "node_id": ar.ORCHESTRATION_SENTINEL,
        "resume_token": token,
        "decided_by": decided_by,
        "org_id": org,
    }
    if reason is not None:
        approval["reason"] = reason
    return {
        "id": event_id or str(uuid.uuid4()),
        "source": "citadel.workflows",
        "detail-type": RESUME_DETAIL_TYPE,
        "detail": {
            "orchestrationId": orchestration_id,
            "orgId": org,
            "approval_decision": approval,
        },
    }


def _token(w, orchestration_id):
    return w.row(orchestration_id)["approvalRequest"]["resumeToken"]


def _completion_event(orchestration_id, node, tool_use_id, data="done"):
    return {
        "id": str(uuid.uuid4()),
        "source": "task.completion",
        "detail": {
            "orchestration_id": orchestration_id,
            "node": node,
            "agent_use_id": tool_use_id,
            "data": data,
        },
    }


@pytest.fixture
def resumed(world, monkeypatch):
    """Capture ``orchestrate`` instead of calling Bedrock."""
    calls = []
    monkeypatch.setattr(index, "orchestrate", lambda **kw: calls.append(kw))
    return calls


# ---------------------------------------------------------------------------
# Park
# ---------------------------------------------------------------------------


class TestPark:
    def test_escalated_call_is_parked_with_a_wait_record_on_the_row(self, world):
        orch = _dispatch_round(world, _tool_use(ESC_AGENT))
        row = world.row(orch["orchestrationId"])

        assert row["status"] == "awaiting_approval"
        req = row["approvalRequest"]
        assert req["scope"] == "orchestration"
        assert req["requestType"] == "escalation"
        assert req["decision"] is None
        assert req["orgId"] == ORG
        assert req["metadata"]["appId"] == APP
        calls = req["metadata"]["calls"]
        assert [c["toolUseId"] for c in calls] == [f"tu-{ESC_AGENT}-1"]
        assert calls[0]["agent"] == ESC_AGENT
        assert calls[0]["inputHash"] == ar.canonical_input_hash({"amount": 1})
        assert row["request_id"]

    def test_expiry_comes_from_the_approval_timeout_env(self, world):
        orch = _dispatch_round(world, _tool_use(ESC_AGENT))
        req = world.row(orch["orchestrationId"])["approvalRequest"]
        requested = datetime.fromisoformat(req["requestedAt"])
        expires = datetime.fromisoformat(req["expiresAt"])
        assert abs((expires - requested) - timedelta(seconds=3600)) < timedelta(
            seconds=5
        )

    def test_expiry_is_clamped_below_the_tracking_row_ttl(self, world, monkeypatch):
        monkeypatch.setenv("APPROVAL_TIMEOUT_SECONDS", str(30 * 86400))
        orch = _dispatch_round(world, _tool_use(ESC_AGENT))
        req = world.row(orch["orchestrationId"])["approvalRequest"]
        wait = datetime.fromisoformat(req["expiresAt"]) - datetime.fromisoformat(
            req["requestedAt"]
        )
        assert wait <= timedelta(seconds=ar.MAX_ORCHESTRATION_WAIT_SECONDS + 5)

    def test_parked_agent_is_tracked_but_never_sent(self, world):
        orch = _dispatch_round(world, _tool_use(ESC_AGENT))
        assert world.sent() == []
        tracking = world.tracking_row(world.row(orch["orchestrationId"])["request_id"])
        assert tracking[ESC_AGENT] is False

    def test_permitted_sibling_is_sent_while_the_escalated_call_waits(self, world):
        orch = _dispatch_round(world, _tool_use(ESC_AGENT), _tool_use(OK_AGENT))
        sent = world.sent()
        assert [url for url, _ in sent] == [f"https://sqs.test/{OK_AGENT}"]
        tracking = world.tracking_row(world.row(orch["orchestrationId"])["request_id"])
        assert tracking[ESC_AGENT] is False and tracking[OK_AGENT] is False

    def test_two_escalations_share_one_request_one_token_one_expiry(self, world):
        orch = _dispatch_round(world, _tool_use(ESC_AGENT), _tool_use(ESC_AGENT_2))
        req = world.row(orch["orchestrationId"])["approvalRequest"]
        assert [c["agent"] for c in req["metadata"]["calls"]] == [
            ESC_AGENT,
            ESC_AGENT_2,
        ]
        assert req["reason"].endswith("+1 more")
        assert len(world.published("execution.paused")) == 1
        assert len(world.metrics(mc.METRIC_SUPERVISOR_APPROVAL_PARKED)) == 1

    def test_paused_event_carries_org_run_and_expiry(self, world):
        orch = _dispatch_round(world, _tool_use(ESC_AGENT))
        ((entry, detail),) = world.published("execution.paused")
        assert entry["Source"] == index.SUPERVISOR_RESPONSE_SOURCE
        assert detail["orchestrationId"] == orch["orchestrationId"]
        assert detail["orgId"] == ORG
        assert detail["runId"] == "run-1"
        assert detail["expiresAt"]
        assert "resumeToken" not in str(detail)

    def test_park_metric_is_emitted_in_the_arbiter_namespace(self, world):
        _dispatch_round(world, _tool_use(ESC_AGENT))
        ((value, unit, dims, namespace),) = world.metrics(
            mc.METRIC_SUPERVISOR_APPROVAL_PARKED
        )
        assert (value, unit, dims, namespace) == (1.0, "Count", {}, "Citadel/Arbiter")

    def test_call_beyond_the_request_bound_is_denied_not_held(self, world, monkeypatch):
        monkeypatch.setattr(ar, "MAX_PENDING_CALLS", 1)
        orch = _dispatch_round(world, _tool_use(ESC_AGENT), _tool_use(ESC_AGENT_2))
        req = world.row(orch["orchestrationId"])["approvalRequest"]
        assert len(req["metadata"]["calls"]) == 1
        assert [d["reason"] for d in orch["denials"]] == [
            "escalation_capacity_exceeded"
        ]

    def test_terminal_escalation_with_the_gate_off_is_a_denial_not_a_stall(
        self, world, monkeypatch
    ):
        monkeypatch.setenv("APPROVAL_GATE_ENABLED", "false")
        orch = _dispatch_round(world, _tool_use(ESC_AGENT))
        row = world.row(orch["orchestrationId"])
        assert row["status"] == "denied"
        assert world.sent() == []
        ((_, detail),) = world.published("task.response")
        assert detail["status"] == "denied"
        assert detail["denials"][0]["reason"] == f"scripted-{ESC_AGENT}"
        assert "request_id" not in row  # nothing was tracked, so nothing can stall


# ---------------------------------------------------------------------------
# Approve
# ---------------------------------------------------------------------------


class TestApprove:
    def test_approve_dispatches_the_parked_call_exactly_once(self, world):
        orch = _dispatch_round(world, _tool_use(ESC_AGENT))
        oid = orch["orchestrationId"]
        index.handler(_decision_event(oid, _token(world, oid)), {})

        (sent,) = world.sent()
        url, body = sent
        assert url == f"https://sqs.test/{ESC_AGENT}"
        assert body["orchestration_id"] == oid
        assert body["agent_use_id"] == f"tu-{ESC_AGENT}-1"
        assert body["node"] == ESC_AGENT
        assert body["agent_input"] == {"amount": 1}
        assert body["orgId"] == ORG

    def test_approve_records_the_decision_and_unparks_the_row(self, world):
        orch = _dispatch_round(world, _tool_use(ESC_AGENT))
        oid = orch["orchestrationId"]
        index.handler(_decision_event(oid, _token(world, oid), decided_by="alice"), {})

        row = world.row(oid)
        assert "status" not in row
        req = row["approvalRequest"]
        assert req["decision"] == "approved"
        assert req["decidedBy"] == "alice"
        assert req["decidedAt"]
        assert req["dispatchClaimedAt"]

    def test_approve_writes_a_deterministic_permit_finding_before_dispatch(self, world):
        orch = _dispatch_round(world, _tool_use(ESC_AGENT))
        oid = orch["orchestrationId"]
        index.handler(_decision_event(oid, _token(world, oid), decided_by="alice"), {})

        fid = ar.escalation_decision_finding_id(oid, f"tu-{ESC_AGENT}-1", "approved")
        item = world.ledger.get_item(Key={"findingId": fid})["Item"]
        assert item["decision"] == "permit"
        assert item["orgId"] == ORG
        assert item["scope_evaluated"] == "supervisor-escalation-decision"
        assert item["reason"].startswith("escalation_approved:")
        assert "alice" in item["reason"]
        assert item["workflowId"] == oid

    def test_approve_emits_execution_resumed_with_org(self, world):
        orch = _dispatch_round(world, _tool_use(ESC_AGENT))
        oid = orch["orchestrationId"]
        index.handler(_decision_event(oid, _token(world, oid), decided_by="alice"), {})

        ((entry, detail),) = world.published("execution.resumed")
        assert entry["Source"] == index.SUPERVISOR_RESPONSE_SOURCE
        assert detail["orchestrationId"] == oid
        assert detail["decision"] == "approved"
        assert detail["decidedBy"] == "alice"
        assert detail["orgId"] == ORG

    def test_approve_emits_decided_and_wait_metrics(self, world):
        orch = _dispatch_round(world, _tool_use(ESC_AGENT))
        oid = orch["orchestrationId"]
        index.handler(_decision_event(oid, _token(world, oid)), {})

        ((v, _, dims, ns),) = world.metrics(mc.METRIC_SUPERVISOR_APPROVAL_DECIDED)
        assert (v, dims, ns) == (1.0, {"Decision": "approved"}, "Citadel/Arbiter")
        ((wait, unit, dims, _),) = world.metrics(
            mc.METRIC_SUPERVISOR_APPROVAL_WAIT_SECONDS
        )
        assert unit == "Seconds" and wait >= 0 and dims == {"Decision": "approved"}

    def test_approve_restarts_the_stall_clock_of_the_tracking_row(self, world):
        orch = _dispatch_round(world, _tool_use(ESC_AGENT))
        oid = orch["orchestrationId"]
        request_id = world.row(oid)["request_id"]
        world.tracking.update_item(
            Key={"requestId": request_id},
            UpdateExpression="SET createdAt = :old",
            ExpressionAttributeValues={":old": 1000},
        )
        index.handler(_decision_event(oid, _token(world, oid)), {})
        assert int(world.tracking_row(request_id)["createdAt"]) > 1000

    def test_same_decision_with_a_new_event_id_does_not_send_twice(self, world):
        orch = _dispatch_round(world, _tool_use(ESC_AGENT))
        oid = orch["orchestrationId"]
        token = _token(world, oid)
        index.handler(_decision_event(oid, token), {})
        index.handler(_decision_event(oid, token), {})
        assert len(world.sent()) == 1
        assert len(world.published("execution.resumed")) == 1

    def test_redelivery_of_the_same_event_id_is_a_no_op(self, world):
        orch = _dispatch_round(world, _tool_use(ESC_AGENT))
        oid = orch["orchestrationId"]
        event = _decision_event(oid, _token(world, oid), event_id="evt-dup")
        index.handler(event, {})
        index.handler(event, {})
        assert len(world.sent()) == 1

    def test_opposite_decision_after_approve_changes_nothing(self, world):
        orch = _dispatch_round(world, _tool_use(ESC_AGENT))
        oid = orch["orchestrationId"]
        token = _token(world, oid)
        index.handler(_decision_event(oid, token, "approved"), {})
        before = world.row(oid)
        index.handler(_decision_event(oid, token, "denied"), {})
        assert world.row(oid) == before
        assert len(world.sent()) == 1
        assert len(world.metrics(mc.METRIC_SUPERVISOR_APPROVAL_CONFLICT)) == 1

    def test_completion_of_the_approved_call_resumes_the_conversation(
        self, world, resumed
    ):
        orch = _dispatch_round(world, _tool_use(ESC_AGENT))
        oid = orch["orchestrationId"]
        index.handler(_decision_event(oid, _token(world, oid)), {})
        index.handler(
            _completion_event(oid, ESC_AGENT, f"tu-{ESC_AGENT}-1", "result"), {}
        )

        (call,) = resumed
        conversation = call["orchestration"]["conversation"]
        results = conversation[-1]["content"]
        assert results[0]["toolResult"]["toolUseId"] == f"tu-{ESC_AGENT}-1"
        assert results[0]["toolResult"]["content"][0]["json"]["data"] == "result"

    def test_sibling_completion_alone_does_not_resume_while_a_call_waits(
        self, world, resumed
    ):
        orch = _dispatch_round(world, _tool_use(ESC_AGENT), _tool_use(OK_AGENT))
        oid = orch["orchestrationId"]
        index.handler(_completion_event(oid, OK_AGENT, f"tu-{OK_AGENT}-1"), {})
        assert resumed == []

    def test_resume_after_siblings_finished_continues_when_the_approved_call_completes(
        self, world, resumed
    ):
        orch = _dispatch_round(world, _tool_use(ESC_AGENT), _tool_use(OK_AGENT))
        oid = orch["orchestrationId"]
        index.handler(_completion_event(oid, OK_AGENT, f"tu-{OK_AGENT}-1"), {})
        index.handler(_decision_event(oid, _token(world, oid)), {})
        index.handler(_completion_event(oid, ESC_AGENT, f"tu-{ESC_AGENT}-1"), {})
        (call,) = resumed
        ids = {
            r["toolResult"]["toolUseId"]
            for r in call["orchestration"]["conversation"][-1]["content"]
        }
        assert ids == {f"tu-{ESC_AGENT}-1", f"tu-{OK_AGENT}-1"}

    def test_approve_dispatches_every_held_call_with_one_decision(self, world):
        orch = _dispatch_round(world, _tool_use(ESC_AGENT), _tool_use(ESC_AGENT_2))
        oid = orch["orchestrationId"]
        index.handler(_decision_event(oid, _token(world, oid)), {})
        assert sorted(url for url, _ in world.sent()) == [
            f"https://sqs.test/{ESC_AGENT}",
            f"https://sqs.test/{ESC_AGENT_2}",
        ]
        for agent in (ESC_AGENT, ESC_AGENT_2):
            fid = ar.escalation_decision_finding_id(oid, f"tu-{agent}-1", "approved")
            assert world.ledger.get_item(Key={"findingId": fid}).get("Item")

    def test_dispatch_uses_the_app_scoped_agent_config(self, world, monkeypatch):
        seen = []
        monkeypatch.setattr(
            index,
            "load_app_scoped_agents",
            lambda app_id: seen.append(app_id) or world.agents_config,
        )
        orch = _dispatch_round(world, _tool_use(ESC_AGENT))
        oid = orch["orchestrationId"]
        index.handler(_decision_event(oid, _token(world, oid)), {})
        assert seen == [APP]


# ---------------------------------------------------------------------------
# Refusals (fail closed)
# ---------------------------------------------------------------------------


class TestRefusals:
    def _parked(self, world):
        orch = _dispatch_round(world, _tool_use(ESC_AGENT))
        return orch["orchestrationId"]

    def _assert_still_parked_and_unsent(self, world, oid):
        assert world.sent() == []
        row = world.row(oid)
        assert row["status"] == "awaiting_approval"
        assert row["approvalRequest"]["decision"] is None

    def test_wrong_token_is_refused(self, world):
        oid = self._parked(world)
        index.handler(_decision_event(oid, "not-the-token"), {})
        self._assert_still_parked_and_unsent(world, oid)
        ((_, _, dims, _),) = world.metrics(mc.METRIC_SUPERVISOR_APPROVAL_RESUME_FAILED)
        assert dims == {"Reason": "token_mismatch"}

    def test_missing_token_is_refused(self, world):
        oid = self._parked(world)
        event = _decision_event(oid, "x")
        del event["detail"]["approval_decision"]["resume_token"]
        index.handler(event, {})
        self._assert_still_parked_and_unsent(world, oid)

    def test_org_disagreement_between_event_and_row_is_refused(self, world):
        oid = self._parked(world)
        index.handler(_decision_event(oid, _token(world, oid), org="org-other"), {})
        self._assert_still_parked_and_unsent(world, oid)
        reasons = [
            d["Reason"]
            for _, _, d, _ in world.metrics(mc.METRIC_SUPERVISOR_APPROVAL_RESUME_FAILED)
        ]
        assert reasons == ["org_mismatch"]

    def test_decision_org_inside_approval_payload_must_match_too(self, world):
        oid = self._parked(world)
        event = _decision_event(oid, _token(world, oid))
        event["detail"]["approval_decision"]["org_id"] = "org-other"
        index.handler(event, {})
        self._assert_still_parked_and_unsent(world, oid)

    def test_tampered_conversation_input_is_refused(self, world):
        oid = self._parked(world)
        row = world.row(oid)
        row["conversation"][-1]["content"][0]["toolUse"]["input"]["amount"] = 999999
        world.orch.put_item(Item=row)
        index.handler(_decision_event(oid, row["approvalRequest"]["resumeToken"]), {})
        self._assert_still_parked_and_unsent(world, oid)
        reasons = [
            d["Reason"]
            for _, _, d, _ in world.metrics(mc.METRIC_SUPERVISOR_APPROVAL_RESUME_FAILED)
        ]
        assert reasons == ["input_hash"]

    def test_unknown_decision_value_is_refused(self, world):
        oid = self._parked(world)
        index.handler(_decision_event(oid, _token(world, oid), "maybe"), {})
        self._assert_still_parked_and_unsent(world, oid)

    def test_missing_orchestration_row_is_logged_and_dropped(self, world):
        index.handler(_decision_event("no-such-orchestration", "tok"), {})
        assert world.sent() == []
        reasons = [
            d["Reason"]
            for _, _, d, _ in world.metrics(mc.METRIC_SUPERVISOR_APPROVAL_RESUME_FAILED)
        ]
        assert reasons == ["missing_row"]

    def test_row_that_was_never_parked_is_refused(self, world):
        orch = _dispatch_round(world, _tool_use(OK_AGENT))
        index.handler(_decision_event(orch["orchestrationId"], "tok"), {})
        assert len(world.sent()) == 1  # only the original PERMIT dispatch
        reasons = [
            d["Reason"]
            for _, _, d, _ in world.metrics(mc.METRIC_SUPERVISOR_APPROVAL_RESUME_FAILED)
        ]
        assert reasons == ["invalid_request"]

    def test_decision_after_expiry_but_before_the_sweep_is_late_not_honoured(
        self, world
    ):
        orch = _dispatch_round(world, _tool_use(ESC_AGENT))
        oid = orch["orchestrationId"]
        token = _token(world, oid)
        world.orch.update_item(
            Key={"orchestrationId": oid},
            UpdateExpression="SET approvalRequest.expiresAt = :past",
            ExpressionAttributeValues={
                ":past": (datetime.now(timezone.utc) - timedelta(minutes=1)).isoformat()
            },
        )
        index.handler(_decision_event(oid, token), {})

        self._assert_still_parked_and_unsent(world, oid)  # the sweep ends it
        assert len(world.metrics(mc.METRIC_SUPERVISOR_APPROVAL_LATE_DECISION)) == 1

    def test_decision_after_the_watchdog_failed_the_row_does_nothing(self, world):
        oid = self._parked(world)
        token = _token(world, oid)
        world.orch.update_item(
            Key={"orchestrationId": oid},
            UpdateExpression=(
                "SET #s = :failed, stalledAt = :t, approvalRequest.#d = :denied, "
                "approvalRequest.decidedBy = :by"
            ),
            ExpressionAttributeNames={"#s": "status", "#d": "decision"},
            ExpressionAttributeValues={
                ":failed": "failed",
                ":t": 1,
                ":denied": "denied",
                ":by": ar.SYSTEM_TIMEOUT_DECIDER,
            },
        )
        index.handler(_decision_event(oid, token), {})
        assert world.sent() == []
        assert world.row(oid)["status"] == "failed"
        assert len(world.metrics(mc.METRIC_SUPERVISOR_APPROVAL_LATE_DECISION)) == 1
        assert world.published("execution.resumed") == []

    def test_ledger_failure_blocks_dispatch_and_lets_the_event_redeliver(
        self, world, monkeypatch
    ):
        oid = self._parked(world)
        token = _token(world, oid)
        event = _decision_event(oid, token, event_id="evt-ledger")

        real_write_finding = index.write_finding

        def boom(finding):
            raise index.LedgerWriteError("ledger down")

        monkeypatch.setattr(index, "write_finding", boom)
        with pytest.raises(index.ResumeRetryable):
            index.handler(event, {})
        self._assert_still_parked_and_unsent(world, oid)
        assert [
            d["Reason"]
            for _, _, d, _ in world.metrics(mc.METRIC_SUPERVISOR_APPROVAL_RESUME_FAILED)
        ] == ["ledger"]
        # The dedupe claim was released, so the same event id is processed on redelivery.
        monkeypatch.setattr(index, "write_finding", real_write_finding)
        index.handler(event, {})
        assert "status" not in world.row(oid)
        assert len(world.sent()) == 1

    def test_existing_ledger_finding_counts_as_already_recorded(self, world):
        oid = self._parked(world)
        fid = ar.escalation_decision_finding_id(oid, f"tu-{ESC_AGENT}-1", "approved")
        world.ledger.put_item(Item={"findingId": fid, "decision": "permit"})
        index.handler(_decision_event(oid, _token(world, oid)), {})
        assert len(world.sent()) == 1


# ---------------------------------------------------------------------------
# Decision racing the end of the park round
# ---------------------------------------------------------------------------


class TestDecisionBeforeTheRoundIsSaved:
    def test_decision_before_request_id_is_saved_raises_and_is_processed_on_redelivery(
        self, world
    ):
        orch = _dispatch_round(world, _tool_use(ESC_AGENT), save=False)
        oid = orch["orchestrationId"]
        # The park-time save wrote the wait record but not request_id yet.
        assert "request_id" not in world.row(oid)
        token = world.row(oid)["approvalRequest"]["resumeToken"]
        event = _decision_event(oid, token, event_id="evt-early")

        with pytest.raises(Exception):
            index.handler(event, {})
        assert world.sent() == []
        assert world.row(oid)["status"] == "awaiting_approval"

        index.save_orchestration(orchestration=orch)  # the round's final save
        index.handler(event, {})  # same event id, delivered again
        assert len(world.sent()) == 1
        assert world.row(oid)["approvalRequest"]["decision"] == "approved"

    def test_the_round_final_save_cannot_erase_a_decision_that_needed_request_id(
        self, world
    ):
        orch = _dispatch_round(world, _tool_use(ESC_AGENT), save=False)
        oid = orch["orchestrationId"]
        token = world.row(oid)["approvalRequest"]["resumeToken"]
        with pytest.raises(Exception):
            index.handler(_decision_event(oid, token), {})
        index.save_orchestration(orchestration=orch)
        row = world.row(oid)
        assert row["status"] == "awaiting_approval"
        assert row["approvalRequest"]["decision"] is None


# ---------------------------------------------------------------------------
# Dispatch failure after the claim
# ---------------------------------------------------------------------------


class TestDispatchFailureAfterClaim:
    def test_send_failure_fails_the_orchestration_and_tells_the_caller(self, world):
        orch = _dispatch_round(world, _tool_use(ESC_AGENT))
        oid = orch["orchestrationId"]
        world.sqs.send_message.side_effect = RuntimeError("sqs down")
        with pytest.raises(RuntimeError):
            index.handler(_decision_event(oid, _token(world, oid)), {})

        row = world.row(oid)
        assert row["status"] == "failed"
        assert row["error"]["type"] == "RuntimeError"
        ((_, detail),) = world.published("task.response")
        assert detail["status"] == "failed"
        assert [
            d["Reason"]
            for _, _, d, _ in world.metrics(mc.METRIC_SUPERVISOR_APPROVAL_RESUME_FAILED)
        ] == ["send"]

    def test_send_failure_is_not_retried_by_a_redelivered_event(self, world):
        orch = _dispatch_round(world, _tool_use(ESC_AGENT))
        oid = orch["orchestrationId"]
        world.sqs.send_message.side_effect = RuntimeError("sqs down")
        event = _decision_event(oid, _token(world, oid), event_id="evt-send")
        with pytest.raises(RuntimeError):
            index.handler(event, {})
        world.sqs.send_message.reset_mock()
        world.sqs.send_message.side_effect = None
        index.handler(event, {})
        world.sqs.send_message.assert_not_called()

    def test_agent_no_longer_approved_at_resume_is_not_dispatched(self, world):
        orch = _dispatch_round(world, _tool_use(ESC_AGENT))
        oid = orch["orchestrationId"]
        # The wait can be hours: the agent's record was revoked meanwhile.
        for agent in world.agents_config["agents"]:
            if agent["name"] == ESC_AGENT:
                agent["registryStatus"] = "REVOKED"
        with pytest.raises(RuntimeError, match="approval gate"):
            index.handler(_decision_event(oid, _token(world, oid)), {})
        assert world.sent() == []
        assert world.row(oid)["status"] == "failed"

    def test_one_refused_call_blocks_every_held_call_of_the_request(self, world):
        orch = _dispatch_round(world, _tool_use(ESC_AGENT), _tool_use(ESC_AGENT_2))
        oid = orch["orchestrationId"]
        for agent in world.agents_config["agents"]:
            if agent["name"] == ESC_AGENT_2:
                agent["registryStatus"] = "REVOKED"
        with pytest.raises(RuntimeError, match="approval gate"):
            index.handler(_decision_event(oid, _token(world, oid)), {})
        assert world.sent() == []  # not even the still-approved first call

    def test_missing_agent_config_fails_the_orchestration_instead_of_pretending_to_send(
        self, world
    ):
        orch = _dispatch_round(world, _tool_use(ESC_AGENT))
        oid = orch["orchestrationId"]
        world.agents_config["agents"] = [
            a for a in world.agents_config["agents"] if a["name"] != ESC_AGENT
        ]
        with pytest.raises(Exception):
            index.handler(_decision_event(oid, _token(world, oid)), {})
        assert world.row(oid)["status"] == "failed"
        assert world.sent() == []


# ---------------------------------------------------------------------------
# Deny
# ---------------------------------------------------------------------------


class TestDeny:
    def test_deny_with_nothing_else_dispatched_ends_the_task_denied(self, world):
        orch = _dispatch_round(world, _tool_use(ESC_AGENT))
        oid = orch["orchestrationId"]
        index.handler(
            _decision_event(oid, _token(world, oid), "denied", reason="no"), {}
        )

        assert world.sent() == []
        row = world.row(oid)
        assert row["status"] == "denied"
        assert row["approvalRequest"]["decision"] == "denied"
        ((_, detail),) = world.published("task.response")
        assert detail["status"] == "denied"
        assert detail["denials"][0]["agent"] == ESC_AGENT
        assert detail["denials"][0]["reason"] == "escalation_denied"

    def test_deny_writes_a_deny_finding(self, world):
        orch = _dispatch_round(world, _tool_use(ESC_AGENT))
        oid = orch["orchestrationId"]
        index.handler(
            _decision_event(oid, _token(world, oid), "denied", decided_by="bob"), {}
        )
        fid = ar.escalation_decision_finding_id(oid, f"tu-{ESC_AGENT}-1", "denied")
        item = world.ledger.get_item(Key={"findingId": fid})["Item"]
        assert item["decision"] == "deny"
        assert item["reason"].startswith("escalation_denied:")
        assert "bob" in item["reason"]

    def test_deny_removes_the_parked_node_from_the_tracking_row(self, world):
        orch = _dispatch_round(world, _tool_use(ESC_AGENT))
        oid = orch["orchestrationId"]
        request_id = world.row(oid)["request_id"]
        index.handler(_decision_event(oid, _token(world, oid), "denied"), {})
        tracking = world.tracking_row(request_id)
        assert ESC_AGENT not in tracking
        assert ESC_AGENT not in tracking["data"]

    def test_deny_emits_decided_metric_and_resumed_event(self, world):
        orch = _dispatch_round(world, _tool_use(ESC_AGENT))
        oid = orch["orchestrationId"]
        index.handler(_decision_event(oid, _token(world, oid), "denied"), {})
        ((_, _, dims, _),) = world.metrics(mc.METRIC_SUPERVISOR_APPROVAL_DECIDED)
        assert dims == {"Decision": "denied"}
        ((_, detail),) = world.published("execution.resumed")
        assert detail["decision"] == "denied"

    def test_deny_with_a_sibling_still_running_waits_for_the_sibling(
        self, world, resumed
    ):
        orch = _dispatch_round(world, _tool_use(ESC_AGENT), _tool_use(OK_AGENT))
        oid = orch["orchestrationId"]
        index.handler(_decision_event(oid, _token(world, oid), "denied"), {})
        assert resumed == []
        assert world.published("task.response") == []

        index.handler(_completion_event(oid, OK_AGENT, f"tu-{OK_AGENT}-1", "ok"), {})
        (call,) = resumed
        results = call["orchestration"]["conversation"][-1]["content"]
        by_id = {r["toolResult"]["toolUseId"]: r["toolResult"] for r in results}
        assert by_id[f"tu-{OK_AGENT}-1"]["content"][0]["json"]["data"] == "ok"
        denied = by_id[f"tu-{ESC_AGENT}-1"]
        assert denied["status"] == "error"
        assert denied["content"][0]["json"]["error"] == "governance_denied"
        assert denied["content"][0]["json"]["reason"] == "escalation_denied"

    def test_deny_after_the_sibling_finished_continues_the_conversation_itself(
        self, world, resumed
    ):
        orch = _dispatch_round(world, _tool_use(ESC_AGENT), _tool_use(OK_AGENT))
        oid = orch["orchestrationId"]
        index.handler(_completion_event(oid, OK_AGENT, f"tu-{OK_AGENT}-1", "ok"), {})
        assert resumed == []
        index.handler(_decision_event(oid, _token(world, oid), "denied"), {})

        (call,) = resumed
        results = call["orchestration"]["conversation"][-1]["content"]
        assert {r["toolResult"]["toolUseId"] for r in results} == {
            f"tu-{ESC_AGENT}-1",
            f"tu-{OK_AGENT}-1",
        }

    def test_exactly_one_of_completion_and_deny_closes_the_round(self, world, resumed):
        """Whichever of {the sibling's completion, the deny} comes last continues
        the conversation, and only that one does."""
        for order in ("completion_first", "deny_first"):
            resumed.clear()
            orch = _dispatch_round(world, _tool_use(ESC_AGENT), _tool_use(OK_AGENT))
            oid = orch["orchestrationId"]
            deny = _decision_event(oid, _token(world, oid), "denied")
            done = _completion_event(oid, OK_AGENT, f"tu-{OK_AGENT}-1")
            first, second = (
                (done, deny) if order == "completion_first" else (deny, done)
            )
            index.handler(first, {})
            assert resumed == [], order
            index.handler(second, {})
            assert len(resumed) == 1, order

    def test_completion_that_read_the_row_before_the_deny_still_answers_the_denied_call(
        self, world, resumed, monkeypatch
    ):
        """The completion handler reads the row first, then closes the tracking
        row. A deny that lands between the two (it records its refusals on the
        row before it removes its node) must not be lost to the stale copy."""
        orch = _dispatch_round(world, _tool_use(ESC_AGENT), _tool_use(OK_AGENT))
        oid = orch["orchestrationId"]
        stale = world.row(oid)  # what the completion handler read, pre-deny
        index.handler(_decision_event(oid, _token(world, oid), "denied"), {})
        monkeypatch.setattr(
            index, "load_orchestration", lambda orchestration_id=None: stale
        )

        index.handler(_completion_event(oid, OK_AGENT, f"tu-{OK_AGENT}-1", "ok"), {})

        (call,) = resumed
        by_id = {
            r["toolResult"]["toolUseId"]: r["toolResult"]
            for r in call["orchestration"]["conversation"][-1]["content"]
        }
        assert by_id[f"tu-{ESC_AGENT}-1"]["status"] == "error"

    def test_deny_after_an_engine_denied_sibling_keeps_both_error_results(
        self, world, resumed
    ):
        world.decisions[OK_AGENT] = index.ArbitrationDecision.DENY
        orch = _dispatch_round(world, _tool_use(ESC_AGENT), _tool_use(OK_AGENT))
        oid = orch["orchestrationId"]
        index.handler(_decision_event(oid, _token(world, oid), "denied"), {})
        # Nothing was dispatched, so the task ends denied with both denials.
        ((_, detail),) = world.published("task.response")
        assert {d["agent"] for d in detail["denials"]} == {ESC_AGENT, OK_AGENT}

    def test_second_event_after_deny_changes_nothing(self, world):
        orch = _dispatch_round(world, _tool_use(ESC_AGENT))
        oid = orch["orchestrationId"]
        token = _token(world, oid)
        index.handler(_decision_event(oid, token, "denied"), {})
        before = world.row(oid)
        index.handler(_decision_event(oid, token, "approved"), {})
        assert world.row(oid) == before
        assert world.sent() == []
        assert len(world.published("task.response")) == 1


# ---------------------------------------------------------------------------
# The supervisor watchdog against the same tables (expiry and the stall sweep)
# ---------------------------------------------------------------------------

_WATCHDOG_PATH = (
    pathlib.Path(__file__).resolve().parents[2] / "supervisorWatchdog" / "index.py"
)


@pytest.fixture
def watchdog(world, monkeypatch):
    """The real watchdog module, pointed at the same moto tables and ledger."""
    spec = importlib.util.spec_from_file_location(
        "supervisor_watchdog_cit032", _WATCHDOG_PATH
    )
    wd = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(wd)
    monkeypatch.setenv("WATCHDOG_TRACKING_TABLE", TRACK_TABLE)
    monkeypatch.setenv("WATCHDOG_ORCHESTRATION_TABLE", ORCH_TABLE)
    monkeypatch.setenv("EVENT_BUS_NAME", "bus")
    monkeypatch.setattr(wd, "_dynamodb", world.ddb)
    monkeypatch.setattr(wd, "_events_client", world.events)
    monkeypatch.setattr(wd, "_cloudwatch_client", world.cw)
    wd._governance()  # loads the real ledger module under its private name
    monkeypatch.setattr(
        sys.modules["_citadel_governance_watchdog.ledger"], "_ddb_resource", world.ddb
    )

    def sweep_in(hours):
        monkeypatch.setattr(
            wd, "_now", lambda: datetime.now(timezone.utc) + timedelta(hours=hours)
        )
        return wd.handler({}, None)

    wd.sweep_in = sweep_in
    return wd


class TestWatchdogInterplay:
    def test_expiry_denies_the_request_records_a_finding_and_tells_the_caller(
        self, world, watchdog
    ):
        orch = _dispatch_round(world, _tool_use(ESC_AGENT))
        oid = orch["orchestrationId"]
        result = watchdog.sweep_in(2)

        assert result["parkedExpired"] == 1
        row = world.row(oid)
        assert row["status"] == "failed"
        assert row["error"]["type"] == "ApprovalTimeout"
        assert row["approvalRequest"]["decision"] == "denied"
        assert row["approvalRequest"]["decidedBy"] == "system:approval_timeout"
        fid = ar.escalation_decision_finding_id(oid, f"tu-{ESC_AGENT}-1", "expired")
        finding = world.ledger.get_item(Key={"findingId": fid})["Item"]
        assert finding["decision"] == "deny"
        assert finding["reason"].startswith("escalation_expired:")
        ((_, detail),) = world.published("task.response")
        assert detail["status"] == "failed"
        ((_, _, dims, _),) = world.metrics(mc.METRIC_SUPERVISOR_APPROVAL_DECIDED)
        assert dims == {"Decision": "expired"}

    def test_a_second_sweep_does_nothing_more(self, world, watchdog):
        _dispatch_round(world, _tool_use(ESC_AGENT))
        watchdog.sweep_in(2)
        again = watchdog.sweep_in(2)
        assert again["parkedExpired"] == 0
        assert len(world.published("task.response")) == 1

    def test_a_decision_after_the_sweep_expired_the_request_is_late(
        self, world, watchdog
    ):
        orch = _dispatch_round(world, _tool_use(ESC_AGENT))
        oid = orch["orchestrationId"]
        token = _token(world, oid)
        watchdog.sweep_in(2)
        index.handler(_decision_event(oid, token), {})

        assert world.sent() == []
        assert world.row(oid)["status"] == "failed"
        assert len(world.metrics(mc.METRIC_SUPERVISOR_APPROVAL_LATE_DECISION)) == 1

    def test_a_sweep_after_the_decision_leaves_the_orchestration_alone(
        self, world, watchdog
    ):
        orch = _dispatch_round(world, _tool_use(ESC_AGENT))
        oid = orch["orchestrationId"]
        index.handler(_decision_event(oid, _token(world, oid)), {})
        result = watchdog.sweep_in(2)

        # Two hours on, an approved call with no worker answer is a stalled
        # worker, not an expired approval.
        assert result["parkedExpired"] == 0
        assert result["stalled"] == 1
        assert world.row(oid)["error"]["type"] == "OrchestrationStalled"
        fid = ar.escalation_decision_finding_id(oid, f"tu-{ESC_AGENT}-1", "expired")
        assert world.ledger.get_item(Key={"findingId": fid}).get("Item") is None

    def test_the_stall_sweep_keeps_the_tracking_row_of_a_parked_round(
        self, world, watchdog
    ):
        orch = _dispatch_round(world, _tool_use(ESC_AGENT))
        oid = orch["orchestrationId"]
        request_id = world.row(oid)["request_id"]
        # Same clock as the request's expiry window, so only sweep 1 runs.
        world.orch.update_item(
            Key={"orchestrationId": oid},
            UpdateExpression="SET approvalRequest.expiresAt = :later",
            ExpressionAttributeValues={
                ":later": (datetime.now(timezone.utc) + timedelta(days=3)).isoformat()
            },
        )
        result = watchdog.sweep_in(2)

        assert result["stalled"] == 0
        assert world.tracking_row(request_id) is not None
        assert world.row(oid)["status"] == "awaiting_approval"

    def test_an_approval_hours_after_the_park_is_not_failed_by_the_stall_sweep(
        self, world, watchdog, resumed
    ):
        orch = _dispatch_round(world, _tool_use(ESC_AGENT))
        oid = orch["orchestrationId"]
        request_id = world.row(oid)["request_id"]
        world.tracking.update_item(  # the round was parked hours ago
            Key={"requestId": request_id},
            UpdateExpression="SET createdAt = :old",
            ExpressionAttributeValues={":old": 1000},
        )
        index.handler(_decision_event(oid, _token(world, oid)), {})
        result = watchdog.sweep_in(0)

        assert result["stalled"] == 0
        assert "failed" != world.row(oid).get("status")
        index.handler(
            _completion_event(oid, ESC_AGENT, f"tu-{ESC_AGENT}-1", "result"), {}
        )
        assert len(resumed) == 1
