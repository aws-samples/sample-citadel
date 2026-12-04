"""Pure helpers that carry parked tool-call identities between the worker and
the step runner (CIT-031 commit 1).

The worker subprocess is model-influenced, so every list that crosses the
subprocess boundary or the EventBridge hop is re-sanitised by the receiver:
call keys must be 64 lowercase hex characters, strings are length-capped, the
list is de-duplicated by ``callKey`` and bounded.
"""
from __future__ import annotations

import os
import sys

_ARBITER = os.path.abspath(os.path.join(os.path.dirname(__file__), '..', '..'))
if _ARBITER not in sys.path:
    sys.path.insert(0, _ARBITER)

from common import approval_requests as ar  # noqa: E402

K1 = 'a' * 64
K2 = 'b' * 64


def _call(key=K1, **over):
    call = {
        'callKey': key,
        'toolName': 'write_db',
        'argsHash': 'c' * 64,
        'idempotencyKey': 'exec-1#n0#write_db#tu-1',
        'toolUseId': 'tu-1',
    }
    call.update(over)
    return call


class TestSanitizePendingCalls:
    def test_valid_call_is_kept_with_known_fields_only(self):
        out = ar.sanitize_pending_calls([_call(extra='drop me')])
        assert out == [_call()]

    def test_non_list_input_yields_empty_list(self):
        assert ar.sanitize_pending_calls(None) == []
        assert ar.sanitize_pending_calls('x') == []
        assert ar.sanitize_pending_calls({'callKey': K1}) == []

    def test_call_key_must_be_64_lowercase_hex(self):
        bad = ['', 'a' * 63, 'a' * 65, 'A' * 64, 'g' * 64, 123, None]
        for key in bad:
            assert ar.sanitize_pending_calls([_call(key=key)]) == [], key

    def test_non_dict_entries_are_dropped(self):
        assert ar.sanitize_pending_calls(['x', 3, None, _call()]) == [_call()]

    def test_duplicates_by_call_key_are_collapsed_keeping_first(self):
        out = ar.sanitize_pending_calls([_call(toolUseId='tu-1'), _call(toolUseId='tu-2')])
        assert len(out) == 1
        assert out[0]['toolUseId'] == 'tu-1'

    def test_list_is_bounded(self):
        raw = [_call(key=f'{i:064x}') for i in range(ar.MAX_PENDING_CALLS + 5)]
        assert len(ar.sanitize_pending_calls(raw)) == ar.MAX_PENDING_CALLS

    def test_strings_are_length_capped_and_non_strings_blanked(self):
        out = ar.sanitize_pending_calls([_call(toolName='t' * 1000, idempotencyKey=7)])
        assert len(out[0]['toolName']) <= 256
        assert out[0]['idempotencyKey'] == ''

    def test_args_hash_must_be_hex_or_is_blanked(self):
        out = ar.sanitize_pending_calls([_call(argsHash='not-a-hash')])
        assert out[0]['argsHash'] == ''


class TestSanitizeCallKeys:
    def test_keeps_valid_keys_in_order_and_dedupes(self):
        assert ar.sanitize_call_keys([K2, K1, K2]) == [K2, K1]

    def test_drops_invalid_and_non_list(self):
        assert ar.sanitize_call_keys([K1, 'nope', 5]) == [K1]
        assert ar.sanitize_call_keys('x') == []
        assert ar.sanitize_call_keys(None) == []

    def test_bounded(self):
        raw = [f'{i:064x}' for i in range(ar.MAX_TOOL_APPROVALS + 3)]
        assert len(ar.sanitize_call_keys(raw)) == ar.MAX_TOOL_APPROVALS
