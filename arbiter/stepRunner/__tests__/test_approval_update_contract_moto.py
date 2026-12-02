"""Real-client (moto) CONTRACT test for the approve/deny UpdateItem calls.

``approve_execution``, ``deny_execution`` and their execution-scoped variants
(``_approve_execution_scoped`` / ``_deny_execution_scoped``) always REMOVE
``pauseRequested`` and ``pausedAt``, and REMOVE ``pendingApproval`` only when no
other undecided approval request remains. They used to declare the
``#pendingApproval`` alias unconditionally, so whenever a second request was
still undecided the alias was declared but never referenced. Real DynamoDB
rejects that with "Value provided in ExpressionAttributeNames unused in
expressions", so approve/deny raised and the decision never persisted.

The FakeTable stand-ins in the other stepRunner tests do not validate unused
aliases, so this test runs the REAL writes against moto.
"""

import json
import os
import sys
from unittest.mock import MagicMock

import boto3
import pytest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

try:
    from moto import mock_aws
except ImportError:  # pragma: no cover
    pytest.skip("moto not installed", allow_module_level=True)

import executor  # noqa: E402
from common.approval_requests import (  # noqa: E402
    AWAITING_APPROVAL,
    EXECUTION_SENTINEL,
    build_approval_request,
)

EXEC_TABLE = "citadel-executions-approval-moto"
WF_TABLE = "citadel-workflows-approval-moto"
ORG = "org-1"
DECIDER = "alice"


@pytest.fixture
def moto_executor(monkeypatch):
    with mock_aws():
        resource = boto3.Session(region_name="us-east-1").resource("dynamodb")
        exec_table = resource.create_table(
            TableName=EXEC_TABLE,
            KeySchema=[{"AttributeName": "executionId", "KeyType": "HASH"}],
            AttributeDefinitions=[
                {"AttributeName": "executionId", "AttributeType": "S"}
            ],
            BillingMode="PAY_PER_REQUEST",
        )
        wf_table = resource.create_table(
            TableName=WF_TABLE,
            KeySchema=[{"AttributeName": "workflowId", "KeyType": "HASH"}],
            AttributeDefinitions=[
                {"AttributeName": "workflowId", "AttributeType": "S"}
            ],
            BillingMode="PAY_PER_REQUEST",
        )
        monkeypatch.setattr(executor, "_executions_table", exec_table)
        monkeypatch.setattr(executor, "_workflows_table", wf_table)
        # The decision write is the unit under test: keep events and dispatch
        # out of it.
        monkeypatch.setattr(executor, "events", MagicMock())
        monkeypatch.setattr(executor, "schedule_frontier", MagicMock())
        wf_table.put_item(
            Item={
                "workflowId": "wf1",
                "definition": json.dumps(
                    {
                        "nodes": [
                            {"id": nid, "data": {}}
                            for nid in ("nodeA", "nodeB", "nodeC")
                        ],
                        "edges": [],
                    }
                ),
            }
        )
        yield exec_table


def _request(**kwargs):
    req = build_approval_request("tool", "needs a human", "agent", org_id=ORG, **kwargs)
    return req


def _seed(exec_table, execution_id, requests, awaiting):
    exec_table.put_item(
        Item={
            "executionId": execution_id,
            "workflowId": "wf1",
            "orgId": ORG,
            "status": AWAITING_APPROVAL,
            "pendingApproval": "Y",
            "pauseRequested": "Y",
            "pausedAt": "2026-01-01T00:00:00+00:00",
            "approvalRequests": requests,
            "nodeResults": {
                nid: {"status": AWAITING_APPROVAL, "agentId": "agentA"}
                for nid in awaiting
            },
        }
    )


def _row(exec_table, execution_id):
    return exec_table.get_item(Key={"executionId": execution_id})["Item"]


def _token(exec_table, execution_id, key):
    return _row(exec_table, execution_id)["approvalRequests"][key]["resumeToken"]


class TestPerNodeApproveDenyWithOtherUndecided:
    def test_approve_one_and_deny_one_with_two_undecided_requests(self, moto_executor):
        exec_table = moto_executor
        for execution_id in ("approve-1", "deny-1"):
            _seed(
                exec_table,
                execution_id,
                {"nodeA": _request(), "nodeB": _request()},
                awaiting=("nodeA", "nodeB"),
            )

        # Pre-fix both calls raised ValidationException (unused #pendingApproval).
        assert executor.approve_execution(
            "approve-1", "nodeA", _token(exec_table, "approve-1", "nodeA"), DECIDER, ORG
        )
        assert executor.deny_execution(
            "deny-1", "nodeA", _token(exec_table, "deny-1", "nodeA"), DECIDER, ORG, "no"
        )

        approved = _row(exec_table, "approve-1")
        assert approved["approvalRequests"]["nodeA"]["decision"] == "approved"
        assert approved["approvalRequests"]["nodeB"]["decision"] is None
        assert approved["nodeResults"]["nodeA"]["status"] == "pending"
        assert approved["nodeResults"]["nodeB"]["status"] == AWAITING_APPROVAL
        assert approved["status"] == "running"
        assert approved["pendingApproval"] == "Y"  # nodeB is still undecided
        assert "pauseRequested" not in approved
        assert "pausedAt" not in approved

        denied = _row(exec_table, "deny-1")
        assert denied["approvalRequests"]["nodeA"]["decision"] == "denied"
        assert denied["approvalRequests"]["nodeA"]["decidedBy"] == DECIDER
        assert denied["approvalRequests"]["nodeB"]["decision"] is None
        assert denied["pendingApproval"] == "Y"  # nodeB is still undecided
        assert "pauseRequested" not in denied
        assert "pausedAt" not in denied
        assert denied["nodeResults"]["nodeA"]["status"] == "failed"

    def test_deciding_the_last_undecided_request_clears_the_marker(self, moto_executor):
        exec_table = moto_executor
        _seed(
            exec_table,
            "approve-last",
            {"nodeA": _request(), "nodeB": _request()},
            awaiting=("nodeA", "nodeB"),
        )
        _seed(
            exec_table,
            "deny-last",
            {"nodeA": _request(), "nodeB": _request()},
            awaiting=("nodeA", "nodeB"),
        )
        # Decide nodeA first (marker stays), then the last one (marker goes).
        assert executor.approve_execution(
            "approve-last",
            "nodeA",
            _token(exec_table, "approve-last", "nodeA"),
            DECIDER,
            ORG,
        )
        assert executor.approve_execution(
            "approve-last",
            "nodeB",
            _token(exec_table, "approve-last", "nodeB"),
            DECIDER,
            ORG,
        )
        # A denial fails the execution, so the denied node must be decided last.
        assert executor.approve_execution(
            "deny-last", "nodeA", _token(exec_table, "deny-last", "nodeA"), DECIDER, ORG
        )
        assert executor.deny_execution(
            "deny-last", "nodeB", _token(exec_table, "deny-last", "nodeB"), DECIDER, ORG
        )

        assert "pendingApproval" not in _row(exec_table, "approve-last")
        assert "pendingApproval" not in _row(exec_table, "deny-last")


class TestScopedApproveDenyWithOtherUndecided:
    """An execution-scoped request plus a still-undecided per-node request."""

    def _seed_scoped(self, exec_table, execution_id):
        _seed(
            exec_table,
            execution_id,
            {
                EXECUTION_SENTINEL: _request(
                    scope="execution", node_ids=["nodeA", "nodeB"]
                ),
                "nodeC": _request(),
            },
            awaiting=("nodeA", "nodeB", "nodeC"),
        )

    def test_scoped_approve_with_other_undecided_request(self, moto_executor):
        exec_table = moto_executor
        self._seed_scoped(exec_table, "scoped-approve")
        token = _token(exec_table, "scoped-approve", EXECUTION_SENTINEL)

        assert executor.approve_execution(
            "scoped-approve", EXECUTION_SENTINEL, token, DECIDER, ORG
        )

        row = _row(exec_table, "scoped-approve")
        assert row["approvalRequests"][EXECUTION_SENTINEL]["decision"] == "approved"
        assert row["approvalRequests"]["nodeC"]["decision"] is None
        assert row["nodeResults"]["nodeA"]["status"] == "pending"
        assert row["nodeResults"]["nodeB"]["status"] == "pending"
        assert row["nodeResults"]["nodeC"]["status"] == AWAITING_APPROVAL
        assert row["pendingApproval"] == "Y"
        assert "pauseRequested" not in row

    def test_scoped_deny_with_other_undecided_request(self, moto_executor):
        exec_table = moto_executor
        self._seed_scoped(exec_table, "scoped-deny")
        token = _token(exec_table, "scoped-deny", EXECUTION_SENTINEL)

        assert executor.deny_execution(
            "scoped-deny", EXECUTION_SENTINEL, token, DECIDER, ORG, "no"
        )

        row = _row(exec_table, "scoped-deny")
        assert row["approvalRequests"][EXECUTION_SENTINEL]["decision"] == "denied"
        assert row["approvalRequests"]["nodeC"]["decision"] is None
        assert row["nodeResults"]["nodeA"]["status"] == "failed"
        assert row["nodeResults"]["nodeB"]["status"] == "failed"
        assert row["pendingApproval"] == "Y"
        assert "pauseRequested" not in row

    def test_scoped_approve_and_deny_without_other_undecided_clear_marker(
        self, moto_executor
    ):
        exec_table = moto_executor
        for execution_id in ("scoped-approve-only", "scoped-deny-only"):
            _seed(
                exec_table,
                execution_id,
                {EXECUTION_SENTINEL: _request(scope="execution", node_ids=["nodeA"])},
                awaiting=("nodeA",),
            )
        assert executor.approve_execution(
            "scoped-approve-only",
            EXECUTION_SENTINEL,
            _token(exec_table, "scoped-approve-only", EXECUTION_SENTINEL),
            DECIDER,
            ORG,
        )
        assert executor.deny_execution(
            "scoped-deny-only",
            EXECUTION_SENTINEL,
            _token(exec_table, "scoped-deny-only", EXECUTION_SENTINEL),
            DECIDER,
            ORG,
        )
        assert "pendingApproval" not in _row(exec_table, "scoped-approve-only")
        assert "pendingApproval" not in _row(exec_table, "scoped-deny-only")
