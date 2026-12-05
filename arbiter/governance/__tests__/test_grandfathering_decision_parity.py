"""Cross-language parity for the mode-aware grandfathering decision (G27).

``decide_grandfathered`` (here) and ``decideGrandfathered`` in
``backend/src/utils/is-grandfathered.ts`` are pinned to the SAME shared case
table, ``backend/src/utils/grandfathering-decision-parity-cases.json``. The
decision lives outside the PARITY-GUARD region, so the region hashes in
``grandfathering-parity-cases.json`` are untouched; the last test here asserts
that explicitly.
"""
from __future__ import annotations

import hashlib
import json
import os
import re
import sys

import pytest

_PROJECT_ROOT = os.path.abspath(
    os.path.join(os.path.dirname(__file__), "..", "..", "..")
)
if _PROJECT_ROOT not in sys.path:
    sys.path.insert(0, _PROJECT_ROOT)

from arbiter.governance.grandfathering import (  # noqa: E402
    CUTOFF_MISSING,
    decide_grandfathered,
)

_UTILS = os.path.join(_PROJECT_ROOT, "backend", "src", "utils")

with open(os.path.join(_UTILS, "grandfathering-decision-parity-cases.json"), encoding="utf-8") as _f:
    _CASES = json.load(_f)["cases"]


def test_decision_fixture_has_unique_branch_ids_and_covers_every_mode() -> None:
    branches = [c["branch"] for c in _CASES]
    assert len(branches) == len(set(branches))
    modes = {c["mode"] for c in _CASES}
    assert {"permissive", "shadow", "strict"} <= modes


@pytest.mark.parametrize("case", _CASES, ids=[c["branch"] for c in _CASES])
def test_decide_grandfathered_matches_shared_case(case: dict) -> None:
    decision = decide_grandfathered(
        case["createdAt"], case["effectiveAt"], case["mode"]
    )
    assert decision.grandfathered is case["expectedGrandfathered"]
    assert decision.reason == case["expectedReason"]


def test_cutoff_missing_literal_matches_the_typescript_constant() -> None:
    with open(os.path.join(_UTILS, "is-grandfathered.ts"), encoding="utf-8") as f:
        ts = f.read()
    match = re.search(r'export const CUTOFF_MISSING = "([^"]+)"', ts)
    assert match is not None
    assert match.group(1) == CUTOFF_MISSING == "cutoff_missing"


def _normalized_region_hash(path: str, comment_prefix: str) -> str:
    with open(path, encoding="utf-8") as f:
        content = f.read()
    begin, end = "PARITY-GUARD:BEGIN", "PARITY-GUARD:END"
    region = content[content.index(begin) + len(begin): content.index(end)]
    kept = []
    for line in region.split("\n"):
        trimmed = line.strip()
        if trimmed == "" or trimmed.startswith(comment_prefix):
            continue
        line = re.sub(r"\\$", "", line.rstrip())
        line = re.sub(r"['\"]", "'", line)
        kept.append(re.sub(r"\s+", " ", line).strip())
    return hashlib.sha256(" ".join(kept).encode("utf-8")).hexdigest()


def test_parity_guarded_regions_still_hash_to_the_pinned_values() -> None:
    """G27 must not touch the guarded rule: the pinned hashes are unchanged."""
    with open(os.path.join(_UTILS, "grandfathering-parity-cases.json"), encoding="utf-8") as f:
        pinned = json.load(f)["regionHashes"]
    assert pinned["python"]["sha256"] == "f3291043ba6818b26efa89030290644a2199247796f3ef2f9fc1aefc083e0ac2"
    assert pinned["ts"]["sha256"] == "291d8c808e03c0376ad3c574ac99ad63bec9fd0e5d6c0d22d4b5e5abb7b3c0d3"
    assert _normalized_region_hash(
        os.path.join(_PROJECT_ROOT, pinned["python"]["file"]), "#"
    ) == pinned["python"]["sha256"]
    assert _normalized_region_hash(
        os.path.join(_PROJECT_ROOT, pinned["ts"]["file"]), "//"
    ) == pinned["ts"]["sha256"]
