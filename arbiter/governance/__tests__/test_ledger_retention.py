"""CIT-569: ledger rows and approval grants are kept for 365 days.

Every writer used to hard-code its own 90 day figure, so the audit trail a
regulated tenant needs vanished after one quarter. The figure now lives in one
place, ``arbiter/governance/retention.py``, mirrored by
``backend/src/utils/ledger-retention.ts`` (pinned equal by
``backend/src/utils/__tests__/ledger-retention.test.ts``). The scheduled
export (``arbiter/ledgerExport``) preserves rows beyond even that.

Covers the two Python writers into the ledger table:
  * ``ledger.write_finding``  (default retention, explicit override kept)
  * ``tool_approval.consume`` (single-use consumption marker)
"""

from __future__ import annotations

import os
import sys
import time
from typing import Any
from unittest.mock import MagicMock

import pytest

_PROJECT_ROOT = os.path.abspath(
    os.path.join(os.path.dirname(__file__), "..", "..", "..")
)
if _PROJECT_ROOT not in sys.path:
    sys.path.insert(0, _PROJECT_ROOT)

from arbiter.governance import ledger, retention  # noqa: E402
from arbiter.governance.models import (
    ArbitrationDecision,
    GovernanceFinding,
)  # noqa: E402

DAY = 86400


def _finding() -> GovernanceFinding:
    return GovernanceFinding(
        workflow_id="wf-1",
        decision=ArbitrationDecision.PERMIT,
        requesting_agent="agent-a",
        target_agent="agent-b",
        reason="scope covers request",
        finding_id="finding-1",
        timestamp=1_700_000_000.0,
        scope_evaluated="unit-001",
        contract_evaluated=None,
        escalation_target=None,
        residual_authority_denial=False,
        trace_id=None,
    )


class _Table:
    def __init__(self) -> None:
        self.items: list[dict[str, Any]] = []

    def put_item(self, **kwargs: Any) -> dict[str, Any]:
        self.items.append(kwargs["Item"])
        return {}


@pytest.fixture
def table(monkeypatch: pytest.MonkeyPatch) -> _Table:
    t = _Table()
    resource = MagicMock()
    resource.Table.return_value = t
    monkeypatch.setenv("GOVERNANCE_LEDGER_TABLE", "ledger-test")
    monkeypatch.setattr(ledger, "_get_dynamodb_resource", lambda: resource)
    return t


def test_retention_constant_is_365_days() -> None:
    assert retention.LEDGER_RETENTION_DAYS == 365


def test_write_finding_defaults_to_the_shared_retention(table: _Table) -> None:
    before = int(time.time())
    ledger.write_finding(_finding())
    after = int(time.time())

    ttl = int(table.items[0]["ttl"])
    assert before + 365 * DAY <= ttl <= after + 365 * DAY


def test_write_finding_default_is_not_a_second_hard_coded_figure() -> None:
    import inspect

    default = inspect.signature(ledger.write_finding).parameters["ttl_days"].default
    assert (
        default is None
    ), "the default must resolve to retention.LEDGER_RETENTION_DAYS"


def test_write_finding_still_honours_an_explicit_figure(table: _Table) -> None:
    before = int(time.time())
    ledger.write_finding(_finding(), ttl_days=7)
    after = int(time.time())

    ttl = int(table.items[0]["ttl"])
    assert before + 7 * DAY <= ttl <= after + 7 * DAY


def test_consumption_marker_uses_the_shared_retention(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from arbiter.governance import tool_approval

    t = _Table()
    resource = MagicMock()
    resource.Table.return_value = t
    monkeypatch.setenv("GOVERNANCE_LEDGER_TABLE", "ledger-test")
    monkeypatch.setattr(tool_approval, "_get_dynamodb_resource", lambda: resource)

    now = 1_800_000_000
    assert tool_approval.consume("org", "wf", "node", "tool", "exec-1", now=now) is True

    assert int(t.items[0]["ttl"]) == now + 365 * DAY


def test_no_writer_keeps_its_own_ninety_day_constant() -> None:
    root = os.path.join(_PROJECT_ROOT, "arbiter", "governance")
    for name in ("ledger.py", "tool_approval.py"):
        with open(os.path.join(root, name), encoding="utf-8") as fh:
            source = fh.read()
        assert "ttl_days: int = 90" not in source, name
        assert "_CONSUMPTION_TTL_DAYS = 90" not in source, name
