"""Every ExpressionAttributeNames alias on the approve/deny UpdateItem calls
must be referenced by the expressions, in both REMOVE branches.

Real DynamoDB rejects an alias that is declared but never used ("Value provided
in ExpressionAttributeNames unused in expressions"). The approve and deny
writes REMOVE ``#pendingApproval`` only when no other undecided approval request
remains, so the alias may be declared only in that branch. The FakeTable
stand-ins in the sibling tests do not validate this, so the check lives here.
"""

import os
import re
import sys
from unittest.mock import MagicMock

import pytest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

import executor  # noqa: E402
from common.approval_requests import (  # noqa: E402
    AWAITING_APPROVAL,
    EXECUTION_SENTINEL,
    build_approval_request,
)

ORG = "org-1"
_ALIAS = re.compile(r"#[A-Za-z0-9_]+")


def _request(**kwargs):
    return build_approval_request(
        "tool", "needs a human", "agent", org_id=ORG, **kwargs
    )


class _RecordingTable:
    """Serves one execution row and records every update_item call."""

    def __init__(self, item):
        self.item = item
        self.updates = []

    def get_item(self, Key):  # noqa: N803 (boto3 signature)
        return {"Item": self.item}

    def update_item(self, **kwargs):
        self.updates.append(kwargs)
        return {}


@pytest.fixture
def run_path(monkeypatch):
    """Run one of the four write paths against a recorded table."""
    monkeypatch.setattr(executor, "events", MagicMock())
    monkeypatch.setattr(executor, "schedule_frontier", MagicMock())
    monkeypatch.setattr(executor, "handle_node_failure", MagicMock())

    def _run(path, other_undecided):
        scoped = path.endswith("scoped")
        requests = (
            {EXECUTION_SENTINEL: _request(scope="execution", node_ids=["nodeA"])}
            if scoped
            else {"nodeA": _request()}
        )
        if other_undecided:
            requests["nodeB"] = _request()
        key = EXECUTION_SENTINEL if scoped else "nodeA"
        item = {
            "executionId": "exec1",
            "workflowId": "wf1",
            "orgId": ORG,
            "status": AWAITING_APPROVAL,
            "approvalRequests": requests,
            "nodeResults": {"nodeA": {"status": AWAITING_APPROVAL}},
        }
        table = _RecordingTable(item)
        monkeypatch.setattr(executor, "_executions_table", table)
        monkeypatch.setattr(executor, "_load_workflow_for_execution", lambda _e: None)
        fn = (
            executor.approve_execution
            if path.startswith("approve")
            else executor.deny_execution
        )
        assert fn("exec1", key, requests[key]["resumeToken"], "alice", ORG)
        assert len(table.updates) == 1
        return table.updates[0]

    return _run


PATHS = ["approve", "deny", "approve-scoped", "deny-scoped"]


def _expression_text(update):
    return update["UpdateExpression"] + " " + update["ConditionExpression"]


@pytest.mark.parametrize("path", PATHS)
@pytest.mark.parametrize("other_undecided", [True, False])
class TestAliasesMatchExpressions:
    def test_every_declared_alias_is_referenced(self, run_path, path, other_undecided):
        update = run_path(path, other_undecided)
        used = set(_ALIAS.findall(_expression_text(update)))
        declared = set(update["ExpressionAttributeNames"])
        assert declared - used == set()

    def test_every_referenced_alias_is_declared(self, run_path, path, other_undecided):
        update = run_path(path, other_undecided)
        used = set(_ALIAS.findall(_expression_text(update)))
        declared = set(update["ExpressionAttributeNames"])
        assert used - declared == set()

    def test_pending_approval_is_removed_only_without_other_undecided(
        self, run_path, path, other_undecided
    ):
        update = run_path(path, other_undecided)
        removed = "#pendingApproval" in update["UpdateExpression"].split(" REMOVE ")[1]
        assert removed is (not other_undecided)
