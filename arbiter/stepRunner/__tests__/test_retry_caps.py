"""
CIT-582 / CIT-594: ``retryPolicy`` values are author-controlled, so the step
runner clamps them to platform maximums before using them.

* ``maxRetries`` is capped at ``MAX_RETRIES_PLATFORM_CAP`` (retry.py).
* ``backoffBase`` / ``backoffMax`` are clamped to ``MAX_BACKOFF_SECONDS_PLATFORM_CAP``,
  the SQS ``DelaySeconds`` ceiling, because the computed backoff is applied as
  the delay on the worker-queue message.

Pure functions only; no AWS.
"""

import math
import os
import sys
from decimal import Decimal

sys.path.insert(0, os.path.join(os.path.dirname(__file__), '..'))

import pytest
from hypothesis import given, settings
from hypothesis import strategies as st

from retry import __doc__ as retry_module_doc
from retry import (
    MAX_BACKOFF_SECONDS_PLATFORM_CAP,
    MAX_RETRIES_PLATFORM_CAP,
    backoff_delay_seconds,
    calculate_backoff,
    effective_backoff_seconds,
    effective_max_retries,
    should_retry,
)

# Anything an author (or a stored definition) could put in a retryPolicy field.
junk_or_numbers = st.one_of(
    st.integers(min_value=-(10**12), max_value=10**12),
    st.floats(allow_nan=True, allow_infinity=True),
    st.decimals(allow_nan=True, allow_infinity=True),
    st.none(),
    st.booleans(),
    st.text(max_size=10),
    st.lists(st.integers(), max_size=3),
)


class TestPlatformConstants:
    def test_max_retries_cap_is_a_small_positive_integer(self):
        assert isinstance(MAX_RETRIES_PLATFORM_CAP, int)
        assert 1 <= MAX_RETRIES_PLATFORM_CAP <= 10

    def test_backoff_cap_is_the_sqs_delay_ceiling(self):
        # SQS DelaySeconds accepts 0..900; the cap must never exceed it.
        assert MAX_BACKOFF_SECONDS_PLATFORM_CAP == 900


class TestEffectiveMaxRetries:
    @given(value=junk_or_numbers)
    @settings(max_examples=300, deadline=None)
    def test_result_is_always_an_int_within_zero_and_the_platform_cap(self, value):
        result = effective_max_retries(value)
        assert isinstance(result, int)
        assert 0 <= result <= MAX_RETRIES_PLATFORM_CAP

    @given(value=st.integers(min_value=0, max_value=10**12))
    @settings(max_examples=200, deadline=None)
    def test_non_negative_integers_are_passed_through_up_to_the_cap(self, value):
        assert effective_max_retries(value) == min(value, MAX_RETRIES_PLATFORM_CAP)

    @given(value=st.integers(min_value=MAX_RETRIES_PLATFORM_CAP + 1, max_value=10**12))
    @settings(max_examples=100, deadline=None)
    def test_values_above_the_cap_are_clamped_to_it(self, value):
        assert effective_max_retries(value) == MAX_RETRIES_PLATFORM_CAP

    @pytest.mark.parametrize('value', [-1, -10**9, None, 'three', True, False, [], {}, float('nan'),
                                       float('-inf'), Decimal('NaN'), Decimal('-3')])
    def test_invalid_or_negative_values_mean_no_retries(self, value):
        assert effective_max_retries(value) == 0

    def test_float_infinity_is_clamped_to_the_cap(self):
        assert effective_max_retries(float('inf')) == MAX_RETRIES_PLATFORM_CAP

    def test_decimal_from_dynamodb_is_accepted(self):
        assert effective_max_retries(Decimal('3')) == 3
        assert effective_max_retries(Decimal('1000')) == MAX_RETRIES_PLATFORM_CAP

    def test_fractional_values_round_down(self):
        assert effective_max_retries(2.9) == 2


class TestShouldRetryHonoursTheCap:
    @given(
        max_retries=st.integers(min_value=0, max_value=10**9),
        attempt=st.integers(min_value=MAX_RETRIES_PLATFORM_CAP, max_value=10**9),
    )
    @settings(max_examples=200, deadline=None)
    def test_never_retries_once_the_platform_cap_is_reached(self, max_retries, attempt):
        assert should_retry('ThrottlingException', ['ThrottlingException'], attempt, max_retries) is False

    def test_still_retries_below_both_the_policy_limit_and_the_cap(self):
        assert should_retry('ThrottlingException', ['ThrottlingException'], 0, 3) is True

    def test_retries_up_to_the_cap_minus_one_when_the_policy_asks_for_more(self):
        last_allowed = MAX_RETRIES_PLATFORM_CAP - 1
        assert should_retry('ThrottlingException', ['ThrottlingException'], last_allowed, 10**6) is True
        assert should_retry('ThrottlingException', ['ThrottlingException'], MAX_RETRIES_PLATFORM_CAP, 10**6) is False

    @given(max_retries=junk_or_numbers, attempt=st.integers(min_value=0, max_value=50))
    @settings(max_examples=200, deadline=None)
    def test_a_malformed_max_retries_never_raises(self, max_retries, attempt):
        assert should_retry('ThrottlingException', ['ThrottlingException'], attempt, max_retries) in (True, False)


class TestEffectiveBackoffSeconds:
    @given(value=junk_or_numbers)
    @settings(max_examples=300, deadline=None)
    def test_result_is_always_a_finite_positive_float_within_the_cap(self, value):
        result = effective_backoff_seconds(value, 1.0)
        assert isinstance(result, float)
        assert math.isfinite(result)
        assert 0 < result <= MAX_BACKOFF_SECONDS_PLATFORM_CAP

    @given(value=st.floats(min_value=0.001, max_value=10**6, allow_nan=False, allow_infinity=False))
    @settings(max_examples=200, deadline=None)
    def test_valid_values_pass_through_up_to_the_cap(self, value):
        assert effective_backoff_seconds(value, 1.0) == min(value, float(MAX_BACKOFF_SECONDS_PLATFORM_CAP))

    @pytest.mark.parametrize('value', [0, -5, None, 'x', True, float('nan'), Decimal('NaN')])
    def test_invalid_or_non_positive_values_fall_back_to_the_default(self, value):
        assert effective_backoff_seconds(value, 7.5) == 7.5

    def test_the_default_is_clamped_too(self):
        assert effective_backoff_seconds(None, 5000.0) == float(MAX_BACKOFF_SECONDS_PLATFORM_CAP)

    @given(base=junk_or_numbers, ceiling=junk_or_numbers, attempt=st.integers(min_value=0, max_value=5))
    @settings(max_examples=200, deadline=None)
    def test_computed_backoff_never_exceeds_the_sqs_ceiling(self, base, ceiling, attempt):
        delay = calculate_backoff(
            attempt,
            effective_backoff_seconds(base, 1.0),
            effective_backoff_seconds(ceiling, 60.0),
        )
        assert 0 <= delay <= MAX_BACKOFF_SECONDS_PLATFORM_CAP


class TestBackoffDelaySeconds:
    @given(backoff=st.floats(min_value=0, max_value=10**7, allow_nan=False, allow_infinity=False))
    @settings(max_examples=200, deadline=None)
    def test_delay_is_an_int_between_zero_and_the_sqs_ceiling(self, backoff):
        delay = backoff_delay_seconds(backoff)
        assert isinstance(delay, int)
        assert 0 <= delay <= MAX_BACKOFF_SECONDS_PLATFORM_CAP

    def test_fractions_round_up_so_the_wait_is_never_shorter_than_computed(self):
        assert backoff_delay_seconds(12.3) == 13
        assert backoff_delay_seconds(12.0) == 12

    def test_zero_and_negative_backoff_mean_no_delay(self):
        assert backoff_delay_seconds(0) == 0
        assert backoff_delay_seconds(-4.0) == 0

    def test_non_finite_backoff_means_no_delay(self):
        assert backoff_delay_seconds(float('nan')) == 0

    def test_above_the_ceiling_is_clamped(self):
        assert backoff_delay_seconds(5000.0) == MAX_BACKOFF_SECONDS_PLATFORM_CAP


def test_module_documents_the_caps():
    doc = retry_module_doc or ''
    assert 'MAX_RETRIES_PLATFORM_CAP' in doc
    assert 'MAX_BACKOFF_SECONDS_PLATFORM_CAP' in doc
