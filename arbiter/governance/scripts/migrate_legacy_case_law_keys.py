#!/usr/bin/env python3
"""Owner-run migration of legacy case-law pattern keys (CIT-465).

Rewrites case-law rows whose ``pattern`` uses ``agent`` / ``target`` to the
keys the engine matches, ``requesting_agent_id`` / ``target_agent_id``. Rows
written by the old admin CLI never fired; after the rewrite they do, so run
``scan_legacy_case_law_keys`` first and review what each row would start to
decide.

Usage (run from the repository root, in the owner's own shell):

    python3 -m arbiter.governance.scripts.migrate_legacy_case_law_keys \
        --table <case-law table> --region <region>            # dry run
    python3 -m arbiter.governance.scripts.migrate_legacy_case_law_keys \
        --table <case-law table> --region <region> --apply    # writes

--dry-run (default): scans and reports what would change; writes nothing.
--apply:             rewrites each row.

Per row, ``--apply`` re-reads the row with a consistent read, refuses it when
it changed since the scan, and writes with a condition on the exact pattern it
read, so a concurrent edit loses the write instead of being overwritten. The
original pattern is kept in ``legacyPattern`` and the time in
``patternMigratedAt`` for rollback. Revoked rows are not touched. A row the
script cannot rewrite on its own (an unknown key, or both spellings of one
key) is refused and left as it is.

Exit 0 when every legacy row was rewritten (or would be), 1 when any row was
refused or errored, 2 on bad arguments.
"""

from __future__ import annotations

import argparse
import json
import sys
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Any, TextIO

from botocore.exceptions import ClientError

from arbiter.governance.scripts.legacy_case_law_keys import (
    REFUSE_CHANGED,
    REFUSE_CONCURRENT,
    REFUSE_UNPARSABLE,
    REFUSE_VANISHED,
    LegacyRow,
    add_common_arguments,
    encode_pattern,
    is_legacy_row,
    open_table,
    parse_pattern,
    plan_rewrite,
    resolve_table_and_region,
    scan_rows,
)


@dataclass
class MigrationCounters:
    scanned: int = 0
    legacy: int = 0
    rewritten: int = 0
    would_rewrite: int = 0
    skipped_revoked: int = 0
    skipped_current: int = 0
    refused: int = 0
    errors: int = 0

    def summary(self, apply: bool) -> str:
        return (
            f"Done. scanned={self.scanned} legacy={self.legacy} "
            f"rewritten={self.rewritten} wouldRewrite={self.would_rewrite} "
            f"skippedRevoked={self.skipped_revoked} "
            f"skippedCurrent={self.skipped_current} refused={self.refused} "
            f"errors={self.errors} dryRun={str(not apply).lower()}"
        )

    @property
    def failed(self) -> bool:
        return self.refused > 0 or self.errors > 0


def _refuse(
    counters: MigrationCounters, out: TextIO, entry_id: str, reason: str
) -> None:
    counters.refused += 1
    print(f"REFUSED {entry_id}: {reason}", file=out)


def _write_row(table: Any, entry_id: str, old_raw: Any, new_raw: Any, now: str) -> None:
    table.update_item(
        Key={"entryId": entry_id},
        UpdateExpression="SET #p = :new, legacyPattern = :old, patternMigratedAt = :ts",
        ConditionExpression="attribute_exists(entryId) AND #p = :old",
        ExpressionAttributeNames={"#p": "pattern"},
        ExpressionAttributeValues={":new": new_raw, ":old": old_raw, ":ts": now},
    )


def _migrate_one(
    table: Any,
    item: dict,
    apply: bool,
    counters: MigrationCounters,
    out: TextIO,
) -> None:
    entry_id = str(item.get("entryId", "?"))
    if item.get("revoked", False):
        counters.skipped_revoked += 1
        return

    pattern, shape = parse_pattern(item.get("pattern"))
    if pattern is None:  # is_legacy_row guarantees an object; stay defensive
        _refuse(counters, out, entry_id, REFUSE_UNPARSABLE)
        return
    new_pattern, reason = plan_rewrite(pattern)
    if new_pattern is None:
        _refuse(counters, out, entry_id, str(reason))
        return

    resolution = LegacyRow.from_item(item).resolution
    change = (
        f"{json.dumps(pattern, sort_keys=True)} -> "
        f"{json.dumps(new_pattern, sort_keys=True)}"
    )
    if not apply:
        counters.would_rewrite += 1
        print(f"[DRY-RUN] Would rewrite {entry_id} ({resolution}): {change}", file=out)
        return

    # Re-read right before the write: the scan may be stale.
    try:
        fresh = table.get_item(Key={"entryId": entry_id}, ConsistentRead=True).get(
            "Item"
        )
    except Exception as err:  # noqa: BLE001 - count it and keep going
        counters.errors += 1
        print(f"ERROR {entry_id}: re-read failed: {err}", file=out)
        return
    if fresh is None:
        _refuse(counters, out, entry_id, REFUSE_VANISHED)
        return
    if fresh.get("revoked", False):
        counters.skipped_revoked += 1
        return
    if not is_legacy_row(fresh):
        counters.skipped_current += 1
        return
    if fresh.get("pattern") != item.get("pattern"):
        _refuse(counters, out, entry_id, REFUSE_CHANGED)
        return

    try:
        _write_row(
            table,
            entry_id,
            fresh["pattern"],
            encode_pattern(new_pattern, shape),
            datetime.now(timezone.utc).isoformat(),
        )
    except ClientError as err:
        if (
            err.response.get("Error", {}).get("Code")
            == "ConditionalCheckFailedException"
        ):
            _refuse(counters, out, entry_id, REFUSE_CONCURRENT)
        else:
            counters.errors += 1
            print(f"ERROR {entry_id}: write failed: {err}", file=out)
        return
    except Exception as err:  # noqa: BLE001 - count it and keep going
        counters.errors += 1
        print(f"ERROR {entry_id}: write failed: {err}", file=out)
        return
    counters.rewritten += 1
    print(f"Rewrote {entry_id} ({resolution}): {change}", file=out)


def run_migration(
    table: Any, apply: bool = False, out: TextIO | None = None
) -> MigrationCounters:
    """Scan ``table`` and rewrite (``apply``) or report each legacy row."""
    out = out or sys.stdout
    mode = "APPLY" if apply else "DRY-RUN"
    print(f"Migrate legacy case-law pattern keys: mode={mode}", file=out)
    items, legacy_items = scan_rows(table)
    counters = MigrationCounters(scanned=len(items), legacy=len(legacy_items))
    for item in legacy_items:
        _migrate_one(table, item, apply, counters, out)
    print(counters.summary(apply), file=out)
    return counters


def _build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="migrate_legacy_case_law_keys",
        description="Rewrite legacy agent/target case-law pattern keys to the "
        "engine's requesting_agent_id/target_agent_id. Dry run by default.",
    )
    add_common_arguments(parser)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--apply", action="store_true", help="Write the rewritten rows.")
    mode.add_argument(
        "--dry-run",
        action="store_true",
        help="Report only (the default).",
    )
    return parser


def main(argv: list[str] | None = None) -> int:
    args = _build_parser().parse_args(argv)
    resolved = resolve_table_and_region(args)
    if resolved is None:
        return 2
    table_name, region = resolved
    try:
        counters = run_migration(open_table(table_name, region), apply=args.apply)
    except Exception as err:  # noqa: BLE001 - report and exit 1
        print(f"Fatal: {err}", file=sys.stderr)
        return 1
    return 1 if counters.failed else 0


if __name__ == "__main__":
    sys.exit(main())
