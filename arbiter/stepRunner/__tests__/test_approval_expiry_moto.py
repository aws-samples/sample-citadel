"""Real-client (moto) test: an approval request cannot be approved after its
``expiresAt`` (Continuum 01a2484c4c7f).

The approve fence checked the resume token, org, node status and decision but
not the request's expiry; only the five-minute timeout watchdog enforced it, so
an approver could approve up to about five minutes late. ``approve_execution``
(per node) and ``_approve_execution_scoped`` now carry an expiry term in their
ConditionExpression. A request with no expiry (``expiresAt`` stored as NULL by
``build_approval_request``, or absent) stays approvable, and denial is never
blocked by expiry (the watchdog denies expired requests itself).

moto evaluates the real ConditionExpression, which the FakeTable stand-ins in
the other stepRunner tests do not.
"""

import json
import os
import sys
from datetime import datetime, timedelta, timezone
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

EXEC_TABLE = "citadel-executions-expiry-moto"
WF_TABLE = "citadel-workflows-expiry-moto"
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
        monkeypatch.setattr(executor, "events", MagicMock())
        monkeypatch.setattr(executor, "schedule_frontier", MagicMock())
        wf_table.put_item(
            Item={
                "workflowId": "wf1",
                "definition": json.dumps(
                    {
                        "nodes": [{"id": nid, "data": {}} for nid in ("nodeA", "nodeB")],
                        "edges": [],
                    }
                ),
            }
        )
        yield exec_table


def _iso(delta_seconds):
    """Same writer format as executor (datetime.now(utc) + delta).isoformat()."""
    return (datetime.now(timezone.utc) + timedelta(seconds=delta_seconds)).isoformat()


def _request(expires_at, **kwargs):
    return build_approval_request(
        "tool", "needs a human", "agent", expires_at=expires_at, org_id=ORG, **kwargs
    )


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
                nid: {"status": AWAITING_APPROVAL, "agentId": "agentA"} for nid in awaiting
            },
        }
    )


def _row(exec_table, execution_id):
    return exec_table.get_item(Key={"executionId": execution_id})["Item"]


def _token(exec_table, execution_id, key):
    return _row(exec_table, execution_id)["approvalRequests"][key]["resumeToken"]


class TestPerNodeApproveExpiry:
    def test_expired_request_is_not_approved_and_nothing_changes(self, moto_executor):
        _seed(moto_executor, "e1", {"nodeA": _request(_iso(-60))}, ("nodeA",))
        before = _row(moto_executor, "e1")

        assert (
            executor.approve_execution(
                "e1", "nodeA", _token(moto_executor, "e1", "nodeA"), DECIDER, ORG
            )
            is False
        )

        after = _row(moto_executor, "e1")
        assert after["approvalRequests"]["nodeA"]["decision"] is None
        assert after["nodeResults"]["nodeA"]["status"] == AWAITING_APPROVAL
        assert after["status"] == before["status"]

    def test_unexpired_request_is_approved(self, moto_executor):
        _seed(moto_executor, "e2", {"nodeA": _request(_iso(300))}, ("nodeA",))

        assert executor.approve_execution(
            "e2", "nodeA", _token(moto_executor, "e2", "nodeA"), DECIDER, ORG
        )
        assert _row(moto_executor, "e2")["approvalRequests"]["nodeA"]["decision"] == "approved"

    def test_request_without_expiry_is_approved(self, moto_executor):
        # build_approval_request stores expiresAt=None, which DynamoDB keeps as NULL.
        _seed(moto_executor, "e3", {"nodeA": _request(None)}, ("nodeA",))
        assert _row(moto_executor, "e3")["approvalRequests"]["nodeA"]["expiresAt"] is None

        assert executor.approve_execution(
            "e3", "nodeA", _token(moto_executor, "e3", "nodeA"), DECIDER, ORG
        )

    def test_request_with_the_attribute_absent_is_approved(self, moto_executor):
        req = _request(None)
        del req["expiresAt"]
        _seed(moto_executor, "e4", {"nodeA": req}, ("nodeA",))

        assert executor.approve_execution(
            "e4", "nodeA", _token(moto_executor, "e4", "nodeA"), DECIDER, ORG
        )

    def test_denial_is_still_allowed_after_expiry(self, moto_executor):
        _seed(moto_executor, "e5", {"nodeA": _request(_iso(-60))}, ("nodeA",))

        assert executor.deny_execution(
            "e5", "nodeA", _token(moto_executor, "e5", "nodeA"), DECIDER, ORG, "late"
        )
        assert _row(moto_executor, "e5")["approvalRequests"]["nodeA"]["decision"] == "denied"

    def test_expiry_without_microseconds_still_compares_correctly(self, moto_executor):
        # isoformat() drops the fraction when microsecond == 0; the comparison
        # must still treat a past whole-second timestamp as expired.
        past = (datetime.now(timezone.utc) - timedelta(seconds=30)).replace(microsecond=0)
        assert "." not in past.isoformat()
        _seed(moto_executor, "e6", {"nodeA": _request(past.isoformat())}, ("nodeA",))

        assert (
            executor.approve_execution(
                "e6", "nodeA", _token(moto_executor, "e6", "nodeA"), DECIDER, ORG
            )
            is False
        )


class TestExecutionScopedApproveExpiry:
    def _seed_scoped(self, exec_table, execution_id, expires_at):
        _seed(
            exec_table,
            execution_id,
            {
                EXECUTION_SENTINEL: _request(
                    expires_at, scope="execution", node_ids=["nodeA", "nodeB"]
                )
            },
            ("nodeA", "nodeB"),
        )

    def test_expired_scoped_request_is_not_approved(self, moto_executor):
        self._seed_scoped(moto_executor, "s1", _iso(-60))

        assert (
            executor.approve_execution(
                "s1",
                EXECUTION_SENTINEL,
                _token(moto_executor, "s1", EXECUTION_SENTINEL),
                DECIDER,
                ORG,
            )
            is False
        )
        row = _row(moto_executor, "s1")
        assert row["approvalRequests"][EXECUTION_SENTINEL]["decision"] is None
        assert row["nodeResults"]["nodeA"]["status"] == AWAITING_APPROVAL

    def test_unexpired_scoped_request_is_approved(self, moto_executor):
        self._seed_scoped(moto_executor, "s2", _iso(300))

        assert executor.approve_execution(
            "s2", EXECUTION_SENTINEL, _token(moto_executor, "s2", EXECUTION_SENTINEL), DECIDER, ORG
        )

    def test_scoped_request_without_expiry_is_approved(self, moto_executor):
        self._seed_scoped(moto_executor, "s3", None)

        assert executor.approve_execution(
            "s3", EXECUTION_SENTINEL, _token(moto_executor, "s3", EXECUTION_SENTINEL), DECIDER, ORG
        )

    def test_scoped_denial_is_still_allowed_after_expiry(self, moto_executor):
        self._seed_scoped(moto_executor, "s4", _iso(-60))

        assert executor.deny_execution(
            "s4",
            EXECUTION_SENTINEL,
            _token(moto_executor, "s4", EXECUTION_SENTINEL),
            DECIDER,
            ORG,
            "late",
        )
