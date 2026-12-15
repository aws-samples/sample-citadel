"""redact_signals redacts secrets inside JSON-encoded string values (CIT-748).

Mirrors backend/src/utils/redact-auth.ts: a string that holds a JSON object or
array is unwrapped up to a bound, redacted by key and value, and encoded again;
a value wrapped beyond the bound is replaced whole; the function never raises.
"""

import json
import os
import re
import sys

from hypothesis import given, settings
from hypothesis import strategies as st

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

from manifest_proposal import (  # noqa: E402
    MAX_JSON_STRING_UNWRAP_DEPTH,
    MAX_REDACT_DEPTH,
    redact_signals,
)

REPO_ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "..", ".."))
TS_HELPER = os.path.join(REPO_ROOT, "backend", "src", "utils", "redact-json-string.ts")


def encode(value, times):
    out = value
    for _ in range(times):
        out = json.dumps(out)
    return out


def decode(text, times):
    out = text
    for _ in range(times):
        out = json.loads(out)
    return out


def ts_constant(name):
    with open(TS_HELPER, encoding="utf-8") as fh:
        match = re.search(rf"export const {name} = (\d+);", fh.read())
    assert match, f"{name} not found in {TS_HELPER}"
    return int(match.group(1))


class TestBoundsMatchTypeScript:
    def test_unwrap_bound_equals_the_typescript_bound(self):
        assert MAX_JSON_STRING_UNWRAP_DEPTH == ts_constant("MAX_JSON_STRING_UNWRAP_DEPTH")

    def test_depth_bound_equals_the_typescript_bound(self):
        assert MAX_REDACT_DEPTH == ts_constant("MAX_REDACT_DEPTH")


class TestJsonEncodedStrings:
    def test_redacts_secret_key_in_single_encoded_string(self):
        out = redact_signals({"body": encode({"password": "hunter2-py-1", "ok": "yes"}, 1)})
        assert "hunter2-py-1" not in json.dumps(out)
        assert decode(out["body"], 1) == {"password": "[REDACTED]", "ok": "yes"}

    def test_redacts_secret_key_in_double_encoded_string(self):
        out = redact_signals({"body": encode({"api_key": "key-double-2", "ok": "yes"}, 2)})
        assert "key-double-2" not in json.dumps(out)
        assert decode(out["body"], 2) == {"api_key": "[REDACTED]", "ok": "yes"}

    def test_redacts_secret_in_array_inside_encoded_string(self):
        out = redact_signals({"body": encode([{"secret": "arr-secret-3"}], 1)})
        assert "arr-secret-3" not in json.dumps(out)

    def test_redacts_secret_value_pattern_inside_encoded_string(self):
        key = "AKIA" + "ABCDEFGHIJKLMNOP"
        out = redact_signals({"body": encode({"note": key}, 2)})
        assert key not in json.dumps(out)

    def test_redacts_at_exactly_the_bound(self):
        n = MAX_JSON_STRING_UNWRAP_DEPTH
        out = redact_signals({"body": encode({"password": "bound-pass-4"}, n)})
        assert "bound-pass-4" not in json.dumps(out)
        assert decode(out["body"], n) == {"password": "[REDACTED]"}

    def test_replaces_a_value_wrapped_beyond_the_bound(self):
        n = MAX_JSON_STRING_UNWRAP_DEPTH + 1
        out = redact_signals({"body": encode({"password": "beyond-pass-5"}, n)})
        assert "beyond-pass-5" not in json.dumps(out)
        assert out["body"] == "[REDACTED]"

    def test_redacts_inside_nested_dicts_and_lists(self):
        out = redact_signals({"a": [{"b": encode({"token": "nested-tok-6"}, 1)}]})
        assert "nested-tok-6" not in json.dumps(out)

    def test_plain_strings_are_unchanged(self):
        value = {
            "a": "hello world",
            "b": "123",
            "c": "true",
            "d": "null",
            "e": '"just a quoted string"',
            "f": "{not json",
        }
        assert redact_signals(value) == value

    def test_hostile_deeply_nested_json_string_does_not_raise(self):
        deep = "[" * 100000 + "]" * 100000
        out = redact_signals({"deep": deep})
        assert out["deep"] == "[REDACTED]"

    def test_json_string_nested_beyond_the_depth_bound_is_replaced_whole(self):
        # Shallow enough for every json parser, so the result does not depend
        # on the parser's own recursion limit (it differs between Python builds).
        n = MAX_REDACT_DEPTH * 3
        deep = "[" * n + '"leaf-secret-8"' + "]" * n
        out = redact_signals({"deep": deep})
        assert out["deep"] == "[REDACTED]"

    def test_json_string_nested_within_the_depth_bound_is_still_redacted_by_key(self):
        n = MAX_REDACT_DEPTH // 4
        deep = "[" * n + '{"password":"within-bound-9"}' + "]" * n
        out = redact_signals({"deep": deep})
        assert "within-bound-9" not in json.dumps(out)
        assert out["deep"] != "[REDACTED]"

    def test_brackets_inside_json_string_values_and_prose_do_not_count_as_nesting(self):
        prose = "see " + "[" * (MAX_REDACT_DEPTH * 3)
        doc = json.dumps({"note": prose, "password": "unbal-10"})
        out = redact_signals({"body": doc, "prose": prose})
        assert "unbal-10" not in json.dumps(out)
        assert decode(out["body"], 1)["note"] == prose
        assert out["prose"] == prose

    def test_secret_survives_not_when_document_holds_an_over_long_integer(self):
        # json.loads raises a plain ValueError (int-string digit limit), not a
        # JSONDecodeError, for an integer of more than 4300 digits.
        doc = '{"password":"HUNTER2","n":' + "9" * 4301 + "}"
        for text in (doc, json.dumps(doc), json.dumps(json.dumps(doc))):
            out = redact_signals({"note": text})
            assert "HUNTER2" not in json.dumps(out)

    def test_document_at_the_integer_limit_is_still_redacted_by_key(self):
        doc = '{"password":"HUNTER2","n":' + "9" * 4300 + "}"
        out = redact_signals({"note": doc})
        assert "HUNTER2" not in json.dumps(out)

    def test_plain_digit_string_over_the_limit_is_replaced(self):
        # The parser refuses it like any other over-long integer, so it fails
        # closed and the value is replaced rather than passed through.
        assert redact_signals({"n": "9" * 4301}) == {"n": "[REDACTED]"}

    def test_hostile_deeply_nested_containers_do_not_raise(self):
        value = {}
        cur = value
        for _ in range(MAX_REDACT_DEPTH * 4):
            cur["k"] = {}
            cur = cur["k"]
        cur["password"] = "deep-container-7"
        assert "deep-container-7" not in json.dumps(redact_signals(value))

    def test_hostile_values_do_not_raise(self):
        class Boom:
            def __str__(self):
                raise RuntimeError("boom")

        for value in ({"x": Boom()}, {"x": b"\xff"}, {"x": float("nan")}, {1: "a"}):
            redact_signals(value)

    def test_nan_and_non_container_json_are_not_treated_as_documents(self):
        assert redact_signals({"a": "NaN", "b": "-1.5", "c": "[1, 2]"}) == {
            "a": "NaN",
            "b": "-1.5",
            "c": "[1, 2]",
        }

    @settings(max_examples=100, deadline=None)
    @given(
        extra=st.integers(min_value=0, max_value=MAX_JSON_STRING_UNWRAP_DEPTH + 4),
        secret=st.from_regex(r"[a-z0-9]{12,20}", fullmatch=True),
    )
    def test_no_encoding_depth_lets_a_secret_through(self, extra, secret):
        out = redact_signals({"body": encode({"password": secret}, extra + 1)})
        assert secret not in json.dumps(out)

    @settings(max_examples=200, deadline=None)
    @given(text=st.text())
    def test_arbitrary_strings_never_raise(self, text):
        redact_signals({"s": text})
