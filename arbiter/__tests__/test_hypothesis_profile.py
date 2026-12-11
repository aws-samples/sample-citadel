"""The arbiter suite runs its property tests without a wall-clock deadline (CIT-764).

hypothesis fails a test with ``DeadlineExceeded`` (reported as ``FlakyFailure``
when the replay is fast) when one example takes longer than 200 ms. The first
call of a test is the slow one under load (imports, cold caches, a busy
runner), so a test that is correct still fails. ``arbiter/conftest.py``
registers and loads one profile that sets ``deadline=None`` and nothing else.
It is compared with ``arbiter-baseline``, the profile that was active before it
(hypothesis's ``ci`` profile on CI, ``default`` elsewhere).
"""
from __future__ import annotations

import time
from datetime import timedelta

from hypothesis import given, settings, strategies as st

_DEFAULT = settings.get_profile("arbiter-baseline")
_slow_first_call_pending = {"value": True}


def test_loaded_profile_has_no_deadline():
    assert settings.default.deadline is None


def test_loaded_profile_changes_nothing_but_the_deadline():
    loaded = settings.default
    assert loaded.max_examples == _DEFAULT.max_examples
    assert loaded.database == _DEFAULT.database
    assert loaded.derandomize == _DEFAULT.derandomize
    assert loaded.suppress_health_check == _DEFAULT.suppress_health_check


def test_a_per_test_deadline_still_overrides_the_profile():
    assert settings(deadline=50).deadline == timedelta(milliseconds=50)


@settings(max_examples=5)
@given(st.integers())
def test_property_without_own_deadline_survives_a_slow_first_call(n):
    # 0.4 s is twice the default deadline. Only the first example is slow, as
    # under load; with the default deadline hypothesis replays it, sees the
    # fast replay and raises FlakyFailure.
    if _slow_first_call_pending["value"]:
        _slow_first_call_pending["value"] = False
        time.sleep(0.4)
    assert isinstance(n, int)
