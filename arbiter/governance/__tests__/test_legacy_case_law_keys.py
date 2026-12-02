"""Tests for the legacy case-law pattern-key scan and migration (CIT-465).

Every test runs against an in-memory fake table. Nothing here, and nothing in
the scripts under test, opens a boto3 session unless ``main()`` is called with
real arguments, and no test does that.
"""

from __future__ import annotations

import io
import json
import os
import sys
from typing import Any, Callable
from unittest.mock import MagicMock

import pytest
from botocore.exceptions import ClientError

_PROJECT_ROOT = os.path.abspath(
    os.path.join(os.path.dirname(__file__), "..", "..", "..")
)
if _PROJECT_ROOT not in sys.path:
    sys.path.insert(0, _PROJECT_ROOT)

from arbiter.governance.hierarchy import _case_law_from_item  # noqa: E402
from arbiter.governance.scripts import (  # noqa: E402
    legacy_case_law_keys,
    migrate_legacy_case_law_keys,
    scan_legacy_case_law_keys,
)
from arbiter.governance.scripts.legacy_case_law_keys import (  # noqa: E402
    is_legacy_row,
    plan_rewrite,
)


class FakeTable:
    """Dict-backed table. Records every write so tests can assert on them."""

    def __init__(self, rows: list[dict[str, Any]]) -> None:
        self.items = {r["entryId"]: dict(r) for r in rows}
        self.scan_calls = 0
        self.get_calls: list[dict[str, Any]] = []
        self.updates: list[dict[str, Any]] = []
        self.before_get: Callable[[str, dict[str, Any]], None] | None = None
        self.fail_update_with: Exception | None = None

    def scan(self, **_: Any) -> dict[str, Any]:
        self.scan_calls += 1
        return {"Items": [dict(v) for v in self.items.values()]}

    def get_item(self, *, Key: dict[str, Any], **kwargs: Any) -> dict[str, Any]:
        self.get_calls.append({"Key": Key, **kwargs})
        if self.before_get:
            self.before_get(Key["entryId"], self.items)
        item = self.items.get(Key["entryId"])
        return {"Item": dict(item)} if item is not None else {}

    def put_item(self, **_: Any) -> None:
        raise AssertionError("migration must not call put_item")

    def delete_item(self, **_: Any) -> None:
        raise AssertionError("migration must not call delete_item")

    def update_item(self, **kwargs: Any) -> dict[str, Any]:
        self.updates.append(kwargs)
        if self.fail_update_with is not None:
            raise self.fail_update_with
        eid = kwargs["Key"]["entryId"]
        values = kwargs["ExpressionAttributeValues"]
        row = self.items.get(eid)
        if row is None or row.get("pattern") != values[":old"]:
            raise ClientError(
                {"Error": {"Code": "ConditionalCheckFailedException"}},
                "UpdateItem",
            )
        row["pattern"] = values[":new"]
        row["legacyPattern"] = values[":old"]
        row["patternMigratedAt"] = values[":ts"]
        return {}


def _row(
    entry_id: str,
    pattern: Any,
    resolution: str = "deny",
    revoked: bool = False,
    created: str = "2026-01-01T00:00:00+00:00",
) -> dict[str, Any]:
    return {
        "entryId": entry_id,
        "pattern": pattern,
        "resolution": resolution,
        "createdAt": created,
        "createdBy": "operator",
        "precedence": 5,
        "revoked": revoked,
    }


_LEGACY = {"agent": "payments-agent", "target": "fraud-agent"}
_ENGINE = {"requesting_agent_id": "payments-agent", "target_agent_id": "fraud-agent"}


@pytest.fixture
def table() -> FakeTable:
    return FakeTable(
        [
            _row("legacy-deny", dict(_LEGACY), "deny"),
            _row("legacy-stop", {"agent": "a", "target": "b"}, "halt"),
            _row("engine-keyed", dict(_ENGINE), "deny"),
            _row("legacy-revoked", dict(_LEGACY), "deny", revoked=True),
        ]
    )


# ---------------------------------------------------------------------------
# Pure helpers
# ---------------------------------------------------------------------------


def test_is_legacy_row_detects_map_and_json_string_patterns() -> None:
    assert is_legacy_row(_row("a", dict(_LEGACY)))
    assert is_legacy_row(_row("a", json.dumps(_LEGACY)))
    assert is_legacy_row(_row("a", {"agent": "x"}))


def test_is_legacy_row_ignores_engine_keyed_and_unparsable_rows() -> None:
    assert not is_legacy_row(_row("a", dict(_ENGINE)))
    assert not is_legacy_row(_row("a", "{nope"))
    assert not is_legacy_row(_row("a", None))


def test_plan_rewrite_renames_both_legacy_keys() -> None:
    assert plan_rewrite(dict(_LEGACY)) == (_ENGINE, None)


def test_plan_rewrite_keeps_other_engine_keys() -> None:
    new, reason = plan_rewrite({"agent": "a", "domain": "payment"})

    assert reason is None
    assert new == {"requesting_agent_id": "a", "domain": "payment"}


def test_plan_rewrite_refuses_a_key_the_engine_cannot_match() -> None:
    new, reason = plan_rewrite({"agent": "a", "tenant": "t"})

    assert new is None
    assert reason is not None and reason.startswith("unknown_key")
    assert "tenant" in reason


@pytest.mark.parametrize(
    "pattern",
    [
        {"agent": "a", "requesting_agent_id": "b"},
        {"requesting_agent_id": "b", "agent": "a"},
    ],
)
def test_plan_rewrite_refuses_when_both_spellings_are_present(
    pattern: dict[str, str],
) -> None:
    new, reason = plan_rewrite(pattern)

    assert new is None
    assert reason is not None and reason.startswith("key_conflict")


def test_rewritten_row_is_accepted_by_the_loader_and_legacy_row_is_not() -> None:
    new, _ = plan_rewrite(dict(_LEGACY))

    assert _case_law_from_item(_row("ok", new), "shadow") is not None
    assert _case_law_from_item(_row("old", dict(_LEGACY)), "shadow") is None


# ---------------------------------------------------------------------------
# Scan
# ---------------------------------------------------------------------------


def test_scan_lists_legacy_rows_with_id_class_agent_target_created(
    table: FakeTable,
) -> None:
    out = io.StringIO()

    rows = scan_legacy_case_law_keys.run_scan(table, out)

    assert sorted(r.entry_id for r in rows) == [
        "legacy-deny",
        "legacy-revoked",
        "legacy-stop",
    ]
    text = out.getvalue()
    assert (
        "legacy-deny | deny | agent=payments-agent | target=fraud-agent | "
        "created=2026-01-01T00:00:00+00:00 | revoked=false"
    ) in text
    assert "engine-keyed" not in text


def test_scan_reports_counts(table: FakeTable) -> None:
    out = io.StringIO()

    scan_legacy_case_law_keys.run_scan(table, out)

    assert "Scanned 4 case-law rows. legacy=3 (active=2 revoked=1)" in out.getvalue()


def test_scan_never_writes(table: FakeTable) -> None:
    before = {k: dict(v) for k, v in table.items.items()}

    scan_legacy_case_law_keys.run_scan(table, io.StringIO())

    assert table.items == before
    assert table.updates == []
    assert table.scan_calls == 1


def test_scan_main_requires_a_table(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    monkeypatch.delenv("CASE_LAW_TABLE", raising=False)

    rc = scan_legacy_case_law_keys.main([])

    assert rc == 2
    assert "--table" in capsys.readouterr().err


def test_scan_main_requires_a_region(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    monkeypatch.delenv("AWS_REGION", raising=False)
    monkeypatch.delenv("AWS_DEFAULT_REGION", raising=False)
    opened = MagicMock()
    monkeypatch.setattr(legacy_case_law_keys, "open_table", opened)
    monkeypatch.setattr(scan_legacy_case_law_keys, "open_table", opened)

    rc = scan_legacy_case_law_keys.main(["--table", "t"])

    assert rc == 2
    assert "Region required" in capsys.readouterr().err
    opened.assert_not_called()


def test_scan_main_uses_the_injected_table_and_exits_zero(
    monkeypatch: pytest.MonkeyPatch,
    table: FakeTable,
    capsys: pytest.CaptureFixture[str],
) -> None:
    opened = MagicMock(return_value=table)
    monkeypatch.setattr(scan_legacy_case_law_keys, "open_table", opened)

    rc = scan_legacy_case_law_keys.main(["--table", "t", "--region", "r"])

    assert rc == 0
    opened.assert_called_once_with("t", "r")
    assert "legacy-deny" in capsys.readouterr().out


def test_scan_main_exits_one_on_read_error(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    bad = MagicMock()
    bad.scan.side_effect = RuntimeError("denied")
    monkeypatch.setattr(scan_legacy_case_law_keys, "open_table", lambda *_: bad)

    rc = scan_legacy_case_law_keys.main(["--table", "t", "--region", "r"])

    assert rc == 1
    assert "denied" in capsys.readouterr().err


# ---------------------------------------------------------------------------
# Migration: dry run (the default)
# ---------------------------------------------------------------------------


def test_migration_defaults_to_dry_run_and_writes_nothing(table: FakeTable) -> None:
    before = {k: dict(v) for k, v in table.items.items()}
    out = io.StringIO()

    counters = migrate_legacy_case_law_keys.run_migration(table, apply=False, out=out)

    assert table.items == before
    assert table.updates == []
    assert counters.would_rewrite == 2
    assert counters.rewritten == 0
    assert "[DRY-RUN] Would rewrite legacy-deny" in out.getvalue()
    assert "dryRun=true" in out.getvalue()


def test_migration_main_is_dry_run_without_apply(
    monkeypatch: pytest.MonkeyPatch, table: FakeTable
) -> None:
    monkeypatch.setattr(migrate_legacy_case_law_keys, "open_table", lambda *_: table)

    rc = migrate_legacy_case_law_keys.main(["--table", "t", "--region", "r"])

    assert rc == 0
    assert table.updates == []


def test_migration_rejects_apply_with_dry_run() -> None:
    with pytest.raises(SystemExit) as exc:
        migrate_legacy_case_law_keys.main(
            ["--table", "t", "--region", "r", "--apply", "--dry-run"]
        )

    assert exc.value.code == 2


# ---------------------------------------------------------------------------
# Migration: --apply
# ---------------------------------------------------------------------------


def test_apply_rewrites_legacy_rows_to_engine_keys(table: FakeTable) -> None:
    counters = migrate_legacy_case_law_keys.run_migration(
        table, apply=True, out=io.StringIO()
    )

    assert table.items["legacy-deny"]["pattern"] == _ENGINE
    assert table.items["legacy-stop"]["pattern"] == {
        "requesting_agent_id": "a",
        "target_agent_id": "b",
    }
    assert counters.rewritten == 2
    assert counters.refused == 0


def test_apply_leaves_engine_keyed_and_revoked_rows_alone(table: FakeTable) -> None:
    counters = migrate_legacy_case_law_keys.run_migration(
        table, apply=True, out=io.StringIO()
    )

    assert table.items["engine-keyed"]["pattern"] == _ENGINE
    assert table.items["legacy-revoked"]["pattern"] == _LEGACY
    assert counters.skipped_revoked == 1
    assert {u["Key"]["entryId"] for u in table.updates} == {
        "legacy-deny",
        "legacy-stop",
    }


def test_apply_keeps_a_json_string_pattern_a_json_string() -> None:
    t = FakeTable([_row("s", json.dumps(_LEGACY))])

    migrate_legacy_case_law_keys.run_migration(t, apply=True, out=io.StringIO())

    stored = t.items["s"]["pattern"]
    assert isinstance(stored, str)
    assert json.loads(stored) == _ENGINE


def test_apply_keeps_the_original_pattern_for_rollback(table: FakeTable) -> None:
    migrate_legacy_case_law_keys.run_migration(table, apply=True, out=io.StringIO())

    row = table.items["legacy-deny"]
    assert row["legacyPattern"] == _LEGACY
    assert row["patternMigratedAt"]


def test_apply_rewritten_row_fires_in_the_engine(table: FakeTable) -> None:
    from arbiter.governance.engine import GovernanceEngine
    from arbiter.governance.models import ArbitrationDecision, DispatchRequest

    migrate_legacy_case_law_keys.run_migration(table, apply=True, out=io.StringIO())
    entry = _case_law_from_item(table.items["legacy-deny"], "shadow")
    assert entry is not None
    engine = GovernanceEngine(
        authority_units=[],
        composition_contracts=[],
        case_law=[entry],
        constitutional_layers=[],
    )
    request = DispatchRequest(
        requesting_agent_id="payments-agent",
        target_agent_id="fraud-agent",
        action_type="invoke_agent",
        domain="d",
        workflow_id="w",
        agent_use_id="u",
    )

    finding = engine.evaluate(request)

    assert finding.decision == ArbitrationDecision.DENY
    assert finding.reason == "case_law:legacy-deny"


def test_apply_rereads_each_row_with_a_consistent_read_before_writing(
    table: FakeTable,
) -> None:
    migrate_legacy_case_law_keys.run_migration(table, apply=True, out=io.StringIO())

    assert {c["Key"]["entryId"] for c in table.get_calls} == {
        "legacy-deny",
        "legacy-stop",
    }
    assert all(c.get("ConsistentRead") is True for c in table.get_calls)


def test_apply_write_is_conditional_on_the_pattern_it_read(table: FakeTable) -> None:
    migrate_legacy_case_law_keys.run_migration(table, apply=True, out=io.StringIO())

    update = next(u for u in table.updates if u["Key"]["entryId"] == "legacy-deny")
    assert "attribute_exists(entryId)" in update["ConditionExpression"]
    assert update["ExpressionAttributeValues"][":old"] == _LEGACY
    assert update["ExpressionAttributeValues"][":new"] == _ENGINE


def test_apply_refuses_a_row_edited_between_scan_and_read(table: FakeTable) -> None:
    def edit(entry_id: str, items: dict[str, dict[str, Any]]) -> None:
        if entry_id == "legacy-deny":
            items[entry_id]["pattern"] = {"agent": "someone-else", "target": "x"}

    table.before_get = edit
    out = io.StringIO()

    counters = migrate_legacy_case_law_keys.run_migration(table, apply=True, out=out)

    assert counters.refused == 1
    assert counters.rewritten == 1
    assert table.items["legacy-deny"]["pattern"]["agent"] == "someone-else"
    assert "REFUSED legacy-deny: changed_since_scan" in out.getvalue()


def test_apply_skips_a_row_migrated_by_someone_else_after_the_scan(
    table: FakeTable,
) -> None:
    def fix(entry_id: str, items: dict[str, dict[str, Any]]) -> None:
        if entry_id == "legacy-deny":
            items[entry_id]["pattern"] = dict(_ENGINE)

    table.before_get = fix

    counters = migrate_legacy_case_law_keys.run_migration(
        table, apply=True, out=io.StringIO()
    )

    assert counters.skipped_current == 1
    assert counters.refused == 0
    assert all(u["Key"]["entryId"] != "legacy-deny" for u in table.updates)


def test_apply_skips_a_row_revoked_after_the_scan(table: FakeTable) -> None:
    def revoke(entry_id: str, items: dict[str, dict[str, Any]]) -> None:
        if entry_id == "legacy-deny":
            items[entry_id]["revoked"] = True

    table.before_get = revoke

    counters = migrate_legacy_case_law_keys.run_migration(
        table, apply=True, out=io.StringIO()
    )

    assert counters.skipped_revoked == 2
    assert table.items["legacy-deny"]["pattern"] == _LEGACY


def test_apply_refuses_a_row_deleted_between_scan_and_read(table: FakeTable) -> None:
    def delete(entry_id: str, items: dict[str, dict[str, Any]]) -> None:
        items.pop("legacy-deny", None)

    table.before_get = delete
    out = io.StringIO()

    counters = migrate_legacy_case_law_keys.run_migration(table, apply=True, out=out)

    assert counters.refused >= 1
    assert "REFUSED legacy-deny: row_vanished" in out.getvalue()


def test_apply_counts_a_lost_conditional_write_as_a_refusal(table: FakeTable) -> None:
    table.fail_update_with = ClientError(
        {"Error": {"Code": "ConditionalCheckFailedException"}}, "UpdateItem"
    )
    out = io.StringIO()

    counters = migrate_legacy_case_law_keys.run_migration(table, apply=True, out=out)

    assert counters.rewritten == 0
    assert counters.refused == 2
    assert "concurrent_modification" in out.getvalue()


def test_apply_counts_other_write_errors_and_keeps_going(table: FakeTable) -> None:
    table.fail_update_with = ClientError(
        {"Error": {"Code": "ProvisionedThroughputExceededException"}}, "UpdateItem"
    )

    counters = migrate_legacy_case_law_keys.run_migration(
        table, apply=True, out=io.StringIO()
    )

    assert counters.errors == 2
    assert counters.rewritten == 0


def test_unfixable_row_is_refused_and_untouched() -> None:
    t = FakeTable(
        [
            _row("odd", {"agent": "a", "tenant": "t"}),
            _row("fine", dict(_LEGACY)),
        ]
    )
    out = io.StringIO()

    counters = migrate_legacy_case_law_keys.run_migration(t, apply=True, out=out)

    assert t.items["odd"]["pattern"] == {"agent": "a", "tenant": "t"}
    assert t.items["fine"]["pattern"] == _ENGINE
    assert counters.refused == 1
    assert counters.rewritten == 1
    assert "REFUSED odd: unknown_key: tenant" in out.getvalue()


def test_dry_run_also_reports_refusals() -> None:
    t = FakeTable([_row("odd", {"agent": "a", "requesting_agent_id": "b"})])
    out = io.StringIO()

    counters = migrate_legacy_case_law_keys.run_migration(t, apply=False, out=out)

    assert counters.refused == 1
    assert "REFUSED odd: key_conflict" in out.getvalue()


def test_second_apply_is_a_no_op(table: FakeTable) -> None:
    migrate_legacy_case_law_keys.run_migration(table, apply=True, out=io.StringIO())
    updates_after_first = len(table.updates)

    counters = migrate_legacy_case_law_keys.run_migration(
        table, apply=True, out=io.StringIO()
    )

    assert len(table.updates) == updates_after_first
    assert counters.rewritten == 0
    assert counters.legacy == 1  # the revoked row still carries legacy keys


def test_summary_line_carries_every_counter(table: FakeTable) -> None:
    out = io.StringIO()

    migrate_legacy_case_law_keys.run_migration(table, apply=True, out=out)

    last = out.getvalue().strip().splitlines()[-1]
    assert last == (
        "Done. scanned=4 legacy=3 rewritten=2 wouldRewrite=0 skippedRevoked=1 "
        "skippedCurrent=0 refused=0 errors=0 dryRun=false"
    )


# ---------------------------------------------------------------------------
# Migration: exit codes
# ---------------------------------------------------------------------------


def test_main_exits_zero_when_everything_is_rewritten(
    monkeypatch: pytest.MonkeyPatch, table: FakeTable
) -> None:
    monkeypatch.setattr(migrate_legacy_case_law_keys, "open_table", lambda *_: table)

    rc = migrate_legacy_case_law_keys.main(["--table", "t", "--region", "r", "--apply"])

    assert rc == 0
    assert table.items["legacy-deny"]["pattern"] == _ENGINE


def test_main_exits_one_when_a_row_is_refused(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    t = FakeTable([_row("odd", {"agent": "a", "tenant": "t"})])
    monkeypatch.setattr(migrate_legacy_case_law_keys, "open_table", lambda *_: t)

    rc = migrate_legacy_case_law_keys.main(["--table", "t", "--region", "r", "--apply"])

    assert rc == 1


def test_main_exits_one_on_a_write_error(
    monkeypatch: pytest.MonkeyPatch, table: FakeTable
) -> None:
    table.fail_update_with = RuntimeError("boom")
    monkeypatch.setattr(migrate_legacy_case_law_keys, "open_table", lambda *_: table)

    rc = migrate_legacy_case_law_keys.main(["--table", "t", "--region", "r", "--apply"])

    assert rc == 1


def test_main_exits_one_on_a_scan_failure(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    bad = MagicMock()
    bad.scan.side_effect = RuntimeError("denied")
    monkeypatch.setattr(migrate_legacy_case_law_keys, "open_table", lambda *_: bad)

    rc = migrate_legacy_case_law_keys.main(["--table", "t", "--region", "r"])

    assert rc == 1
    assert "denied" in capsys.readouterr().err


def test_main_requires_table_and_region(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    monkeypatch.delenv("CASE_LAW_TABLE", raising=False)
    monkeypatch.delenv("AWS_REGION", raising=False)
    monkeypatch.delenv("AWS_DEFAULT_REGION", raising=False)
    opened = MagicMock()
    monkeypatch.setattr(migrate_legacy_case_law_keys, "open_table", opened)

    assert migrate_legacy_case_law_keys.main([]) == 2
    assert migrate_legacy_case_law_keys.main(["--table", "t"]) == 2
    opened.assert_not_called()


def test_importing_the_scripts_does_not_import_boto3() -> None:
    import subprocess

    code = (
        "import sys; sys.modules['boto3'] = None; "
        "import arbiter.governance.scripts.scan_legacy_case_law_keys; "
        "import arbiter.governance.scripts.migrate_legacy_case_law_keys"
    )
    result = subprocess.run(
        [sys.executable, "-c", code],
        cwd=_PROJECT_ROOT,
        capture_output=True,
        text=True,
        timeout=30,
    )

    assert result.returncode == 0, result.stderr
