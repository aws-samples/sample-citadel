"""CIT-032: pure helpers for the supervisor escalation wait record.

A supervisor orchestration parked on an ESCALATE decision carries one approval
request on its orchestration row (scope ``orchestration``). One request holds
every escalated call of the turn and one decision covers them all (the same
rule CIT-031 uses for held tool calls).
"""

from __future__ import annotations

import os
import sys
from datetime import datetime, timedelta, timezone
from decimal import Decimal

import pytest
from hypothesis import given, settings
from hypothesis import strategies as st

_ARBITER = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))
if _ARBITER not in sys.path:
    sys.path.insert(0, _ARBITER)

from common import approval_requests as ar  # noqa: E402


def _call(n=1, **over):
    call = ar.build_escalation_call(
        tool_use_id=f"tu-{n}",
        agent=f"agent-{n}",
        tool_input={"x": n},
        finding_id=f"f-{n}",
        reason=f"reason-{n}",
    )
    call.update(over)
    return call


def _request(calls=None, **over):
    kwargs = dict(
        calls=calls or [_call(1)],
        requested_by="supervisor",
        wait_seconds=3600,
        org_id="org-1",
        app_id="app-1",
    )
    kwargs.update(over)
    return ar.build_orchestration_escalation_request(**kwargs)


class TestSentinelAndConstants:
    def test_orchestration_sentinel_is_reserved_double_underscore_id(self):
        assert ar.ORCHESTRATION_SENTINEL == "__orchestration__"
        assert ar.ORCHESTRATION_SENTINEL.startswith("__")
        assert ar.ORCHESTRATION_SENTINEL != ar.EXECUTION_SENTINEL

    def test_max_wait_stays_below_the_seven_day_tracking_row_ttl(self):
        assert ar.MAX_ORCHESTRATION_WAIT_SECONDS == 6 * 24 * 3600
        assert ar.MAX_ORCHESTRATION_WAIT_SECONDS < 7 * 24 * 3600

    def test_system_timeout_decider_literal_is_pinned(self):
        assert ar.SYSTEM_TIMEOUT_DECIDER == "system:approval_timeout"


class TestClampWaitSeconds:
    def test_default_when_unset_or_invalid(self):
        for raw in (None, "", "abc", "-5", "0", 0, -1, 1.5, True):
            assert (
                ar.clamp_wait_seconds(raw) == ar.DEFAULT_ORCHESTRATION_WAIT_SECONDS
            ), raw

    def test_value_inside_bounds_is_kept(self):
        assert ar.clamp_wait_seconds("3600") == 3600
        assert ar.clamp_wait_seconds(7200) == 7200

    def test_value_above_six_days_is_clamped(self):
        assert (
            ar.clamp_wait_seconds(str(30 * 86400)) == ar.MAX_ORCHESTRATION_WAIT_SECONDS
        )

    def test_value_below_minimum_is_raised(self):
        assert ar.clamp_wait_seconds("1") == ar.MIN_TIMEOUT_SECONDS


class TestCanonicalInputHash:
    def test_hash_is_64_lowercase_hex(self):
        h = ar.canonical_input_hash({"a": 1})
        assert len(h) == 64 and h == h.lower()
        int(h, 16)

    def test_key_order_does_not_change_hash(self):
        assert ar.canonical_input_hash({"a": 1, "b": 2}) == ar.canonical_input_hash(
            {"b": 2, "a": 1}
        )

    def test_different_input_changes_hash(self):
        assert ar.canonical_input_hash({"a": 1}) != ar.canonical_input_hash({"a": 2})

    def test_decimal_round_trip_from_dynamodb_hashes_the_same(self):
        original = {"n": 3, "f": 1.5, "nested": [1, {"k": 2.0}]}
        from_ddb = {
            "n": Decimal("3"),
            "f": Decimal("1.5"),
            "nested": [Decimal("1"), {"k": Decimal("2")}],
        }
        assert ar.canonical_input_hash(original) == ar.canonical_input_hash(from_ddb)

    def test_non_dict_inputs_are_hashable(self):
        assert ar.canonical_input_hash("text") != ar.canonical_input_hash("other")
        assert ar.canonical_input_hash(None) == ar.canonical_input_hash(None)

    @settings(max_examples=100, deadline=None)
    @given(
        st.dictionaries(
            st.text(max_size=8),
            st.one_of(
                st.integers(-1000, 1000), st.text(max_size=8), st.booleans(), st.none()
            ),
        )
    )
    def test_property_decimal_conversion_preserves_hash(self, data):
        as_ddb = {
            k: (Decimal(v) if isinstance(v, int) and not isinstance(v, bool) else v)
            for k, v in data.items()
        }
        assert ar.canonical_input_hash(data) == ar.canonical_input_hash(as_ddb)


class TestBuildEscalationCall:
    def test_call_carries_identity_and_input_hash_not_the_input(self):
        call = _call(1)
        assert call == {
            "toolUseId": "tu-1",
            "agent": "agent-1",
            "inputHash": ar.canonical_input_hash({"x": 1}),
            "findingId": "f-1",
            "reason": "reason-1",
        }

    def test_strings_are_length_capped(self):
        call = ar.build_escalation_call(
            tool_use_id="t" * 1000,
            agent="a" * 1000,
            tool_input={},
            finding_id="f" * 1000,
            reason="r" * 5000,
        )
        assert len(call["toolUseId"]) <= 256
        assert len(call["agent"]) <= 256
        assert len(call["findingId"]) <= 256
        assert len(call["reason"]) <= 500


class TestBuildOrchestrationEscalationRequest:
    def test_request_has_orchestration_scope_and_open_decision(self):
        req = _request()
        assert req["requestType"] == "escalation"
        assert req["scope"] == "orchestration"
        assert req["requestedBy"] == "supervisor"
        assert (
            req["decision"] is None
            and req["decidedBy"] is None
            and req["decidedAt"] is None
        )
        assert req["orgId"] == "org-1"
        assert req["resumeToken"]

    def test_expires_at_is_requested_at_plus_wait(self):
        req = _request(wait_seconds=3600)
        requested = datetime.fromisoformat(req["requestedAt"])
        expires = datetime.fromisoformat(req["expiresAt"])
        assert abs((expires - requested) - timedelta(seconds=3600)) < timedelta(
            seconds=5
        )
        assert expires.tzinfo is not None

    def test_metadata_holds_calls_app_and_approver_role(self):
        req = _request(calls=[_call(1), _call(2)])
        assert [c["toolUseId"] for c in req["metadata"]["calls"]] == ["tu-1", "tu-2"]
        assert req["metadata"]["appId"] == "app-1"
        assert req["metadata"]["approverRole"] == "architect"

    def test_app_id_omitted_when_absent(self):
        req = _request(app_id=None)
        assert "appId" not in req["metadata"]

    def test_reason_names_first_agent_and_count_of_the_rest(self):
        one = _request(calls=[_call(1)])
        assert "agent-1" in one["reason"] and "reason-1" in one["reason"]
        assert "+" not in one["reason"].split("agent=")[-1]
        two = _request(calls=[_call(1), _call(2), _call(3)])
        assert two["reason"].endswith("+2 more")

    def test_token_is_never_reused_between_requests(self):
        assert _request()["resumeToken"] != _request()["resumeToken"]


class TestAppendEscalationCall:
    def test_append_adds_call_and_keeps_token_and_expiry(self):
        req = _request()
        token, expiry = req["resumeToken"], req["expiresAt"]
        assert ar.append_escalation_call(req, _call(2)) is True
        assert [c["toolUseId"] for c in req["metadata"]["calls"]] == ["tu-1", "tu-2"]
        assert req["resumeToken"] == token
        assert req["expiresAt"] == expiry
        assert req["reason"].endswith("+1 more")

    def test_duplicate_tool_use_id_is_not_added_twice(self):
        req = _request()
        assert ar.append_escalation_call(req, _call(1)) is True
        assert len(req["metadata"]["calls"]) == 1

    def test_append_beyond_bound_is_refused(self):
        req = _request(calls=[_call(i) for i in range(ar.MAX_PENDING_CALLS)])
        assert ar.append_escalation_call(req, _call(999)) is False
        assert len(req["metadata"]["calls"]) == ar.MAX_PENDING_CALLS


class TestSanitizeEscalationCalls:
    def test_well_formed_calls_survive(self):
        assert ar.sanitize_escalation_calls([_call(1)]) == [_call(1)]

    def test_unknown_fields_dropped_and_malformed_entries_skipped(self):
        raw = [
            _call(1, extra="x"),
            "bad",
            None,
            {"toolUseId": "x"},
            _call(2, inputHash="nothex"),
        ]
        assert ar.sanitize_escalation_calls(raw) == [_call(1)]

    def test_non_list_yields_empty(self):
        assert ar.sanitize_escalation_calls(None) == []
        assert ar.sanitize_escalation_calls({"a": 1}) == []

    def test_bounded_and_deduplicated(self):
        raw = [_call(i % 3) for i in range(60)]
        out = ar.sanitize_escalation_calls(raw)
        assert [c["toolUseId"] for c in out] == ["tu-0", "tu-1", "tu-2"]
        many = [_call(i) for i in range(ar.MAX_PENDING_CALLS + 7)]
        assert len(ar.sanitize_escalation_calls(many)) == ar.MAX_PENDING_CALLS


class TestDecisionFindingId:
    def test_deterministic_and_distinct_per_decision_and_call(self):
        a = ar.escalation_decision_finding_id("o1", "tu-1", "approved")
        assert a == ar.escalation_decision_finding_id("o1", "tu-1", "approved")
        assert a != ar.escalation_decision_finding_id("o1", "tu-1", "denied")
        assert a != ar.escalation_decision_finding_id("o1", "tu-2", "approved")
        assert a != ar.escalation_decision_finding_id("o2", "tu-1", "approved")
        assert len(a) == 32  # uuid hex


@pytest.mark.parametrize("decision", ["approved", "denied", "expired"])
def test_decision_finding_id_accepts_every_terminal_decision(decision):
    assert ar.escalation_decision_finding_id("o", "t", decision)
