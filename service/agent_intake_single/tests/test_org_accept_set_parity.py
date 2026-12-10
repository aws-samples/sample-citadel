"""Accept-set parity: intake catalogue, arbiter tenant guard, backend TypeScript.

The intake image is built from service/agent_intake_single only, so it cannot
import arbiter code. It carries its own copy of the sentinel
(org_constants.ALL_ORGS) and its own visibility rule. This file pins the three
implementations to the same accept set: only the session organisation and
"All Organizations" are visible. A blank, missing or non-string orgId is never
a wildcard.
"""
import importlib.util
import os
import re
import sys

from hypothesis import given, strategies as st

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

import org_constants

REPO_ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "..", ".."))
TENANT_GUARD_PATH = os.path.join(REPO_ROOT, "arbiter", "common", "tenant_guard.py")
TS_CONSTANTS_PATH = os.path.join(REPO_ROOT, "backend", "src", "utils", "org-constants.ts")


def _load_tenant_guard():
    spec = importlib.util.spec_from_file_location("_parity_tenant_guard", TENANT_GUARD_PATH)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


tenant_guard = _load_tenant_guard()


def _guard_accepts(org_value, session_org: str) -> bool:
    record = {"agentId": "x", "orgId": org_value}
    if org_value is None:
        record = {"agentId": "x"}
    try:
        tenant_guard.require_same_org(
            record, session_org, component="parity", allow_system=True
        )
        return True
    except tenant_guard.OrgMismatchError:
        return False


def _guard_filter_accepts(org_value, session_org: str) -> bool:
    item = {"agentId": "x"} if org_value is None else {"agentId": "x", "orgId": org_value}
    return bool(
        tenant_guard.filter_by_org(
            [item], session_org, allow_system=True, component="parity"
        )
    )


def _intake_accepts(org_value, session_org: str) -> bool:
    return org_constants.is_visible_org(org_value, session_org)


def test_sentinel_is_identical_in_all_three_runtimes():
    with open(TS_CONSTANTS_PATH, encoding="utf8") as f:
        ts = f.read()
    match = re.search(r'export const ALL_ORGS = "([^"]*)"', ts)
    assert match, "ALL_ORGS not found in org-constants.ts"
    assert org_constants.ALL_ORGS == tenant_guard.ALL_ORGS == match.group(1)


def test_typescript_system_org_test_is_sentinel_equality_only():
    with open(TS_CONSTANTS_PATH, encoding="utf8") as f:
        ts = f.read()
    match = re.search(r"export function isSystemOrg\([^)]*\)[^{]*\{(.*?)\n\}", ts, re.S)
    assert match, "isSystemOrg not found in org-constants.ts"
    assert match.group(1).strip() == "return v === ALL_ORGS;"


def test_blank_and_missing_org_are_not_shared_in_intake_and_guard():
    for impl in (_intake_accepts, _guard_accepts, _guard_filter_accepts):
        assert impl("", "tenant-A") is False, impl.__name__
        assert impl(None, "tenant-A") is False, impl.__name__


def test_all_organizations_and_own_org_are_accepted_in_intake_and_guard():
    for impl in (_intake_accepts, _guard_accepts, _guard_filter_accepts):
        assert impl(org_constants.ALL_ORGS, "tenant-A") is True, impl.__name__
        assert impl("tenant-A", "tenant-A") is True, impl.__name__
        assert impl("tenant-B", "tenant-A") is False, impl.__name__


BLANKS = ["", " ", "  ", "\t", "\n"]


def test_blank_or_whitespace_org_is_not_shared_on_either_side_in_all_three():
    for impl in (_intake_accepts, _guard_accepts, _guard_filter_accepts):
        for blank in BLANKS:
            # record blank, session blank (equal): must not match
            assert impl(blank, blank) is False, (impl.__name__, repr(blank))
            # record blank, real session org
            assert impl(blank, "tenant-A") is False, (impl.__name__, repr(blank))
            # blank session org never sees a tenant row or the shared sentinel
            assert impl("tenant-A", blank) is False, (impl.__name__, repr(blank))
            assert impl(org_constants.ALL_ORGS, blank) is False, (impl.__name__, repr(blank))


@given(
    item_org=st.one_of(st.none(), st.just(""), st.text(max_size=30)),
    session_org=st.text(min_size=1, max_size=30).filter(lambda s: s.strip() != ""),
)
def test_intake_and_guard_accept_exactly_session_org_and_all_orgs(item_org, session_org):
    expected = (
        item_org is not None
        and item_org.strip() != ""
        and item_org in (session_org, org_constants.ALL_ORGS)
    )
    assert _intake_accepts(item_org, session_org) is expected
    assert _guard_accepts(item_org, session_org) is expected
    assert _guard_filter_accepts(item_org, session_org) is expected
