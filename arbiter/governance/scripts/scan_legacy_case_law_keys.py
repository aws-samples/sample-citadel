#!/usr/bin/env python3
"""Read-only scan for legacy-keyed case-law rows (CIT-465).

Lists every row of the case-law table whose ``pattern`` still uses the keys
``agent`` / ``target`` instead of ``requesting_agent_id`` / ``target_agent_id``.
Such rows never fire and the loader skips them. The scan only calls
``Table.scan``; it has no write path.

Usage (run from the repository root, in the owner's own shell):

    python3 -m arbiter.governance.scripts.scan_legacy_case_law_keys \
        --table <case-law table> --region <region>

Output: one line per row (entryId, ruling class, agent, target, createdAt,
revoked) and a summary line. Exit 0 on success, 1 on a read error, 2 on bad
arguments. Run ``migrate_legacy_case_law_keys`` (dry-run first) to rewrite.
"""

from __future__ import annotations

import argparse
import sys
from typing import Any, TextIO

from arbiter.governance.scripts.legacy_case_law_keys import (
    LegacyRow,
    add_common_arguments,
    open_table,
    resolve_table_and_region,
    scan_rows,
)


def run_scan(table: Any, out: TextIO | None = None) -> list[LegacyRow]:
    """Print the legacy-keyed rows of ``table`` and return them."""
    out = out or sys.stdout
    items, legacy_items = scan_rows(table)
    rows = [LegacyRow.from_item(item) for item in legacy_items]
    for row in rows:
        print(row.format(), file=out)
    active = sum(1 for r in rows if not r.revoked)
    print(
        f"Scanned {len(items)} case-law rows. "
        f"legacy={len(rows)} (active={active} revoked={len(rows) - active})",
        file=out,
    )
    return rows


def _build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="scan_legacy_case_law_keys",
        description="Read-only: list case-law rows that use the legacy "
        "agent/target pattern keys.",
    )
    add_common_arguments(parser)
    return parser


def main(argv: list[str] | None = None) -> int:
    args = _build_parser().parse_args(argv)
    resolved = resolve_table_and_region(args)
    if resolved is None:
        return 2
    table_name, region = resolved
    try:
        run_scan(open_table(table_name, region))
    except Exception as err:  # noqa: BLE001 - report and exit 1
        print(f"Fatal: {err}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
