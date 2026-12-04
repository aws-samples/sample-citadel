"""Policy metadata that rides a parked tool call (CIT-031 commit 2).

A park signal crosses the model-influenced agent subprocess and an
EventBridge hop, so the receiver re-validates every policy field: enums are
closed, strings are capped, and an unknown value is dropped, never passed on.
"""

from __future__ import annotations

import os
import sys

_ARBITER = os.path.abspath(os.path.join(os.path.dirname(__file__), '..', '..'))
if _ARBITER not in sys.path:
    sys.path.insert(0, _ARBITER)

from common import approval_requests as ar  # noqa: E402

K1 = 'a' * 64


def _call(**over):
    call = {
        'callKey': K1,
        'toolName': 'write_db',
        'argsHash': 'c' * 64,
        'idempotencyKey': 'exec-1#n0#write_db#tu-1',
        'toolUseId': 'tu-1',
    }
    call.update(over)
    return call


class TestPolicyFieldsOnPendingCalls:
    def test_policy_fields_are_kept_when_valid(self):
        out = ar.sanitize_pending_calls(
            [
                _call(
                    policyId='p-1',
                    policyVersion=3,
                    riskClass='high',
                    cacheScope='execution',
                    approverRole='admin',
                    timeoutSeconds=900,
                )
            ]
        )
        assert out[0]['policyId'] == 'p-1'
        assert out[0]['policyVersion'] == 3
        assert out[0]['riskClass'] == 'high'
        assert out[0]['cacheScope'] == 'execution'
        assert out[0]['approverRole'] == 'admin'
        assert out[0]['timeoutSeconds'] == 900

    def test_a_call_without_policy_fields_is_unchanged(self):
        assert ar.sanitize_pending_calls([_call()]) == [_call()]

    def test_invalid_values_are_dropped_not_kept(self):
        out = ar.sanitize_pending_calls(
            [
                _call(
                    policyId='x' * 500,
                    policyVersion='3',
                    riskClass='extreme',
                    cacheScope='forever',
                    approverRole='root',
                    timeoutSeconds=5,
                )
            ]
        )
        assert set(out[0]) == set(_call())

    def test_booleans_are_not_integers(self):
        out = ar.sanitize_pending_calls(
            [_call(policyVersion=True, timeoutSeconds=True)]
        )
        assert 'policyVersion' not in out[0] and 'timeoutSeconds' not in out[0]

    def test_timeout_outside_the_policy_range_is_dropped(self):
        for bad in (0, 59, 604801, -1):
            assert (
                'timeoutSeconds'
                not in ar.sanitize_pending_calls([_call(timeoutSeconds=bad)])[0]
            )
        for ok in (60, 604800):
            assert (
                ar.sanitize_pending_calls([_call(timeoutSeconds=ok)])[0][
                    'timeoutSeconds'
                ]
                == ok
            )


class TestToolScopeKey:
    def test_is_64_hex_and_stable(self):
        key = ar.tool_scope_key('write_db')
        assert len(key) == 64 and key == ar.tool_scope_key('write_db')
        assert all(c in '0123456789abcdef' for c in key)

    def test_folds_case_and_hyphens_like_the_policy_matcher(self):
        assert ar.tool_scope_key('Write-DB') == ar.tool_scope_key('write_db')

    def test_differs_by_tool(self):
        assert ar.tool_scope_key('a') != ar.tool_scope_key('b')

    def test_never_equals_a_call_key_of_the_same_tool(self):
        """Different preimage: an execution-scope approval cannot be forged by
        (or confused with) a call-scope one."""
        import hashlib

        call_key = hashlib.sha256(b'write_db\x00' + b'0' * 64).hexdigest()
        assert ar.tool_scope_key('write_db') != call_key


class TestApprovalExpiry:
    def test_no_timeouts_means_no_expiry(self):
        assert ar.earliest_timeout_seconds([_call(), _call(key='b')]) is None

    def test_the_shortest_timeout_of_the_held_calls_wins(self):
        calls = [_call(timeoutSeconds=900), _call(timeoutSeconds=120), _call()]
        assert ar.earliest_timeout_seconds(calls) == 120

    def test_non_dict_entries_are_ignored(self):
        assert (
            ar.earliest_timeout_seconds([None, 'x', _call(timeoutSeconds=300)]) == 300
        )


class TestStrictestApproverRole:
    def test_default_is_architect(self):
        assert ar.strictest_approver_role([_call()]) == 'architect'
        assert ar.strictest_approver_role([]) == 'architect'

    def test_admin_wins_over_architect(self):
        calls = [_call(approverRole='architect'), _call(approverRole='admin')]
        assert ar.strictest_approver_role(calls) == 'admin'
