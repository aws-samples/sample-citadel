"""CIT-569 / CIT-649: ledger rows and approval grants are kept for a
per-environment number of days (default 365).

Every writer used to hard-code its own 90 day figure, so the audit trail a
regulated tenant needs vanished after one quarter. The figure now lives in one
place, ``arbiter/governance/retention.py``, mirrored by
``backend/src/utils/ledger-retention.ts`` (pinned equal by
``backend/src/utils/__tests__/ledger-retention.test.ts``). The scheduled
export (``arbiter/ledgerExport``) preserves rows beyond even that.

CIT-649: the figure is the ``LEDGER_RETENTION_DAYS`` environment variable, set
on each writer Lambda by the stacks from a validated synth-time setting. A
writer that does not receive it, or receives an unusable value, keeps 365.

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


@pytest.fixture(autouse=True)
def _no_retention_setting(monkeypatch: pytest.MonkeyPatch) -> None:
    """Every test starts without the setting; a test that wants one sets it."""
    monkeypatch.delenv("LEDGER_RETENTION_DAYS", raising=False)


def test_default_retention_is_365_days() -> None:
    assert retention.DEFAULT_LEDGER_RETENTION_DAYS == 365


def test_bounds_are_30_and_3650_days() -> None:
    assert retention.MIN_LEDGER_RETENTION_DAYS == 30
    assert retention.MAX_LEDGER_RETENTION_DAYS == 3650


def test_unset_setting_means_the_default() -> None:
    assert retention.ledger_retention_days() == 365


@pytest.mark.parametrize("raw", ["30", "365", "730", "3650"])
def test_in_range_integer_is_used(
    monkeypatch: pytest.MonkeyPatch, raw: str
) -> None:
    monkeypatch.setenv("LEDGER_RETENTION_DAYS", raw)
    assert retention.ledger_retention_days() == int(raw)


@pytest.mark.parametrize(
    "raw",
    ["", "   ", "abc", "0", "-5", "29", "3651", "1.5", "365.0", "0x10", "1e3", " 730", "730 "],
)
def test_unusable_setting_falls_back_to_the_default(
    monkeypatch: pytest.MonkeyPatch, raw: str
) -> None:
    # The stacks reject these at synth; a writer never fails a ledger write
    # over a bad value, it keeps today's 365.
    monkeypatch.setenv("LEDGER_RETENTION_DAYS", raw)
    assert retention.ledger_retention_days() == 365


def test_write_finding_defaults_to_the_shared_retention(table: _Table) -> None:
    before = int(time.time())
    ledger.write_finding(_finding())
    after = int(time.time())

    ttl = int(table.items[0]["ttl"])
    assert before + 365 * DAY <= ttl <= after + 365 * DAY


def test_write_finding_uses_a_non_default_setting(
    table: _Table, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("LEDGER_RETENTION_DAYS", "730")
    before = int(time.time())
    ledger.write_finding(_finding())
    after = int(time.time())

    ttl = int(table.items[0]["ttl"])
    assert before + 730 * DAY <= ttl <= after + 730 * DAY


def test_write_finding_uses_a_shorter_setting(
    table: _Table, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("LEDGER_RETENTION_DAYS", "90")
    before = int(time.time())
    ledger.write_finding(_finding())
    after = int(time.time())

    ttl = int(table.items[0]["ttl"])
    assert before + 90 * DAY <= ttl <= after + 90 * DAY


def test_write_finding_explicit_figure_beats_the_setting(
    table: _Table, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("LEDGER_RETENTION_DAYS", "730")
    before = int(time.time())
    ledger.write_finding(_finding(), ttl_days=7)
    after = int(time.time())

    ttl = int(table.items[0]["ttl"])
    assert before + 7 * DAY <= ttl <= after + 7 * DAY


def test_write_finding_ignores_an_unusable_setting(
    table: _Table, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("LEDGER_RETENTION_DAYS", "abc")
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
    ), "the default must resolve through retention.ledger_retention_days()"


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


def test_consumption_marker_uses_a_non_default_setting(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from arbiter.governance import tool_approval

    t = _Table()
    resource = MagicMock()
    resource.Table.return_value = t
    monkeypatch.setenv("GOVERNANCE_LEDGER_TABLE", "ledger-test")
    monkeypatch.setenv("LEDGER_RETENTION_DAYS", "730")
    monkeypatch.setattr(tool_approval, "_get_dynamodb_resource", lambda: resource)

    now = 1_800_000_000
    assert tool_approval.consume("org", "wf", "node", "tool", "exec-1", now=now) is True

    assert int(t.items[0]["ttl"]) == now + 730 * DAY


def test_no_writer_keeps_its_own_ninety_day_constant() -> None:
    root = os.path.join(_PROJECT_ROOT, "arbiter", "governance")
    for name in ("ledger.py", "tool_approval.py"):
        with open(os.path.join(root, name), encoding="utf-8") as fh:
            source = fh.read()
        assert "ttl_days: int = 90" not in source, name
        assert "_CONSUMPTION_TTL_DAYS = 90" not in source, name
