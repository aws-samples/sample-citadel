"""Organisation visibility rule for the intake agent's agent catalogue.

Only the session organisation and the ``All Organizations`` sentinel are
visible. A blank, missing or non-string orgId is never shared: it fails
closed, the same as the backend (backend/src/utils/org-constants.ts) and the
arbiter tenant guard (arbiter/common/tenant_guard.py).

The intake image is built from this directory alone, so it cannot import the
arbiter's constant. This copy is pinned to the other two by
tests/test_org_accept_set_parity.py.
"""
from __future__ import annotations

ALL_ORGS = "All Organizations"


def is_visible_org(item_org: object, session_org: str) -> bool:
    """True when a record's orgId is the session org or the shared sentinel.

    A blank or whitespace-only orgId on either side never matches, so a blank
    session cannot see blank rows (or anything else).
    """
    if not isinstance(item_org, str) or item_org.strip() == "":
        return False
    if not isinstance(session_org, str) or session_org.strip() == "":
        return False
    return item_org == session_org or item_org == ALL_ORGS
