"""Shared logic for the legacy case-law pattern-key scan and migration (CIT-465).

Before CIT-465 the case-law admin CLI wrote ``pattern = {"agent": ...,
"target": ...}``. ``GovernanceEngine._matches_pattern`` matches pattern keys
against ``DispatchRequest`` fields (``requesting_agent_id``,
``target_agent_id``), so those rows never fired. The hierarchy loader now
skips them with a warning. This module finds them and computes the rewrite.

Nothing here talks to AWS on its own: every function takes a table object
(``scan`` / ``get_item`` / ``update_item``), so tests pass a fake. The two
entry points are ``scan_legacy_case_law_keys`` (read-only) and
``migrate_legacy_case_law_keys`` (dry-run by default).
"""

from __future__ import annotations

import argparse
import json
import os
import sys
from dataclasses import dataclass
from typing import Any

from arbiter.common.dynamo_pagination import collect_items
from arbiter.governance.policy_validation import (
    ENGINE_PATTERN_KEYS,
    LEGACY_PATTERN_KEYS,
)

# Refusal reasons (stable strings; they appear in the migration output).
REFUSE_UNKNOWN_KEY = "unknown_key"
REFUSE_KEY_CONFLICT = "key_conflict"
REFUSE_UNPARSABLE = "pattern_unparsable"
REFUSE_CHANGED = "changed_since_scan"
REFUSE_CONCURRENT = "concurrent_modification"
REFUSE_VANISHED = "row_vanished"
REFUSE_WRITE_ERROR = "write_error"

_MAX_PAGES = 10000


class PatternShape:
    """How the pattern attribute is stored, so the rewrite keeps the shape."""

    MAP = "map"
    JSON_STRING = "json_string"


def parse_pattern(raw: Any) -> tuple[dict | None, str]:
    """Return ``(pattern, shape)``; ``pattern`` is ``None`` when unparsable.

    The loader accepts a map or a JSON string holding an object, so does this.
    """
    if isinstance(raw, dict):
        return raw, PatternShape.MAP
    if isinstance(raw, str):
        try:
            value = json.loads(raw)
        except (json.JSONDecodeError, TypeError, ValueError):
            return None, PatternShape.JSON_STRING
        if isinstance(value, dict):
            return value, PatternShape.JSON_STRING
        return None, PatternShape.JSON_STRING
    return None, PatternShape.MAP


def is_legacy_row(row: Any) -> bool:
    """True when the row's pattern carries at least one legacy key."""
    if not isinstance(row, dict):
        return False
    pattern, _ = parse_pattern(row.get("pattern"))
    return pattern is not None and any(k in LEGACY_PATTERN_KEYS for k in pattern)


def plan_rewrite(pattern: dict) -> tuple[dict | None, str | None]:
    """Compute the engine-keyed pattern, or a refusal reason.

    Returns ``(new_pattern, None)`` on success and ``(None, reason)`` when the
    row cannot be rewritten without a human decision:

    * ``unknown_key``: a key that is neither legacy nor one the engine matches
      (renaming the legacy keys would still leave a row that never fires);
    * ``key_conflict``: a legacy key and its engine key are both present.
    """
    unknown = sorted(
        str(k)
        for k in pattern
        if k not in LEGACY_PATTERN_KEYS and k not in ENGINE_PATTERN_KEYS
    )
    if unknown:
        return None, f"{REFUSE_UNKNOWN_KEY}: {', '.join(unknown)}"
    new_pattern: dict = {}
    for key, value in pattern.items():
        new_key = LEGACY_PATTERN_KEYS.get(key, key)
        if new_key in new_pattern:
            return None, f"{REFUSE_KEY_CONFLICT}: {key} and {new_key}"
        new_pattern[new_key] = value
    return new_pattern, None


def encode_pattern(pattern: dict, shape: str) -> Any:
    """Serialise ``pattern`` the way the row stored it."""
    if shape == PatternShape.JSON_STRING:
        return json.dumps(pattern, sort_keys=True)
    return pattern


@dataclass(frozen=True)
class LegacyRow:
    """The columns the scan reports for one legacy-keyed row."""

    entry_id: str
    resolution: str
    agent: str
    target: str
    created_at: str
    revoked: bool

    @classmethod
    def from_item(cls, item: dict) -> "LegacyRow":
        pattern, _ = parse_pattern(item.get("pattern"))
        pattern = pattern or {}
        return cls(
            entry_id=str(item.get("entryId", "?")),
            resolution=str(item.get("resolution", "?")),
            agent=str(pattern.get("agent", "-")),
            target=str(pattern.get("target", "-")),
            created_at=str(item.get("createdAt", "?")),
            revoked=bool(item.get("revoked", False)),
        )

    def format(self) -> str:
        return (
            f"{self.entry_id} | {self.resolution} | agent={self.agent} | "
            f"target={self.target} | created={self.created_at} | "
            f"revoked={str(self.revoked).lower()}"
        )


def scan_rows(table: Any) -> tuple[list[dict], list[dict]]:
    """Return ``(all_items, legacy_items)``. Read-only: only calls ``scan``."""
    items = collect_items(table.scan, max_pages=_MAX_PAGES, raise_on_cap=True)
    return items, [item for item in items if is_legacy_row(item)]


# ---------------------------------------------------------------------------
# CLI plumbing shared by both entry points (CIT-287: no silent region default)
# ---------------------------------------------------------------------------


def add_common_arguments(parser: argparse.ArgumentParser) -> None:
    parser.add_argument(
        "--table",
        default=os.environ.get("CASE_LAW_TABLE", ""),
        help="Case-law DynamoDB table name (default: $CASE_LAW_TABLE).",
    )
    parser.add_argument(
        "--region",
        default="",
        help="AWS region (default: $AWS_REGION, then $AWS_DEFAULT_REGION).",
    )


def resolve_table_and_region(args: argparse.Namespace) -> tuple[str, str] | None:
    """Return ``(table, region)`` or print the problem and return ``None``."""
    if not args.table:
        print("error: pass --table or set CASE_LAW_TABLE.", file=sys.stderr)
        return None
    region = (
        args.region
        or os.environ.get("AWS_REGION")
        or os.environ.get("AWS_DEFAULT_REGION")
    )
    if not region:
        print(
            "error: Region required: pass --region or set AWS_REGION",
            file=sys.stderr,
        )
        return None
    return args.table, region


def open_table(table_name: str, region: str) -> Any:
    """Build the real DynamoDB table handle. Only ``main()`` calls this."""
    import boto3  # lazy: importing this module must not touch AWS

    return boto3.resource("dynamodb", region_name=region).Table(table_name)
