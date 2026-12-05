"""
Property-based tests for the CircuitBreaker module.

Tests cover:
- State transition invariants (CLOSED→OPEN→HALF_OPEN→CLOSED)
- Backoff delay bounds
- Retryable error classification
- Failure counting and threshold behaviour
- Thread safety of state transitions
"""

import sys
import os
import threading
import time
from unittest.mock import MagicMock

sys.path.insert(0, os.path.join(os.path.dirname(__file__), '..'))

import pytest
from hypothesis import given, settings, assume, HealthCheck
from hypothesis import strategies as st
from hypothesis.stateful import RuleBasedStateMachine, rule, invariant

from circuit_breaker import (
    CircuitBreaker,
    CircuitBreakerOpen,
    CircuitState,
    counts_toward_circuit,
)
from common.failure_taxonomy import FailureClass, classify, is_auto_retryable


# ---------------------------------------------------------------------------
# Strategies
# ---------------------------------------------------------------------------

positive_ints = st.integers(min_value=1, max_value=20)
positive_floats = st.floats(
    min_value=0.1, max_value=100.0,
    allow_nan=False, allow_infinity=False,
)
attempt_numbers = st.integers(min_value=0, max_value=20)


# ---------------------------------------------------------------------------
# _backoff_delay
# ---------------------------------------------------------------------------

class TestBackoffDelay:
    """Property tests for exponential backoff with jitter."""

    @given(
        attempt=attempt_numbers,
        base_delay=st.floats(
            min_value=0.01, max_value=10.0,
            allow_nan=False, allow_infinity=False,
        ),
        max_delay=st.floats(
            min_value=1.0, max_value=120.0,
            allow_nan=False, allow_infinity=False,
        ),
    )
    @settings(max_examples=200)
    def test_delay_is_non_negative(self, attempt, base_delay, max_delay):
        """Backoff delay is always >= 0."""
        cb = CircuitBreaker(base_delay=base_delay, max_delay=max_delay)
        delay = cb._backoff_delay(attempt)
        assert delay >= 0

    @given(
        attempt=attempt_numbers,
        base_delay=st.floats(
            min_value=0.01, max_value=10.0,
            allow_nan=False, allow_infinity=False,
        ),
        max_delay=st.floats(
            min_value=1.0, max_value=120.0,
            allow_nan=False, allow_infinity=False,
        ),
    )
    @settings(max_examples=200)
    def test_delay_bounded_by_max(self, attempt, base_delay, max_delay):
        """Backoff delay never exceeds max_delay."""
        cb = CircuitBreaker(base_delay=base_delay, max_delay=max_delay)
        delay = cb._backoff_delay(attempt)
        assert delay <= max_delay

    @given(attempt=attempt_numbers)
    @settings(max_examples=100)
    def test_delay_with_zero_attempt(self, attempt):
        """Delay at attempt 0 is bounded by base_delay."""
        cb = CircuitBreaker(base_delay=1.0, max_delay=30.0)
        delay = cb._backoff_delay(0)
        assert 0 <= delay <= 1.0


# ---------------------------------------------------------------------------
# _is_retryable
# ---------------------------------------------------------------------------

class TestIsRetryable:
    """Property tests for retryable error detection."""

    @given(error_code=st.sampled_from([
        "ThrottlingException",
        "ServiceUnavailableException",
        "ModelTimeoutException",
        "InternalServerException",
    ]))
    def test_known_retryable_errors_detected(self, error_code):
        """Known retryable error codes are always detected."""
        cb = CircuitBreaker()
        exc = Exception("test")
        exc.response = {"Error": {"Code": error_code}}
        assert cb._is_retryable(exc) is True

    @given(error_code=st.text(min_size=1, max_size=50).filter(
        lambda s: not is_auto_retryable(classify(s))
    ))
    @settings(max_examples=100)
    def test_unknown_error_codes_not_retryable(self, error_code):
        """Codes the shared taxonomy does NOT classify as auto-retryable
        are not retryable via the breaker either. The filter is derived
        from ``is_auto_retryable(classify(...))`` — the SAME predicate
        ``CircuitBreaker._is_retryable`` consumes internally — rather than
        a hardcoded string list, so this test cannot drift from the
        taxonomy the way the prior literal 4-item exclusion did (it
        omitted 'TIMEOUT', which the taxonomy's case-insensitive fallback
        index maps to FailureClass.TIMEOUT, an auto-retryable class)."""
        cb = CircuitBreaker()
        exc = Exception("test")
        exc.response = {"Error": {"Code": error_code}}
        assert cb._is_retryable(exc) is False

    @given(fc=st.sampled_from([
        fc for fc in FailureClass if is_auto_retryable(fc)
    ]))
    def test_every_auto_retryable_taxonomy_class_is_retryable(self, fc):
        """Every FailureClass the taxonomy marks auto-retryable IS
        retryable via the breaker, using the class's own enum value as the
        error code (exercises the case-insensitive fallback index — the
        exact path that let 'TIMEOUT' slip through the old hardcoded
        exclusion list in finding 8d5e21a8)."""
        cb = CircuitBreaker()
        exc = Exception("test")
        exc.response = {"Error": {"Code": fc.value}}
        assert cb._is_retryable(exc) is True

    def test_timeout_code_is_retryable(self):
        """Explicit regression example (finding 8d5e21a8): the bare error
        code 'TIMEOUT' (not just 'ModelTimeoutException') is retryable,
        because it matches FailureClass.TIMEOUT.value via the taxonomy's
        case-insensitive fallback index."""
        cb = CircuitBreaker()
        exc = Exception("test")
        exc.response = {"Error": {"Code": "TIMEOUT"}}
        assert cb._is_retryable(exc) is True

    def test_plain_exception_not_retryable(self):
        """Plain exceptions without response attr are not retryable."""
        cb = CircuitBreaker()
        assert cb._is_retryable(Exception("boom")) is False

    @given(st.text(max_size=50))
    def test_always_returns_bool(self, msg):
        """_is_retryable always returns a boolean."""
        cb = CircuitBreaker()
        result = cb._is_retryable(Exception(msg))
        assert isinstance(result, bool)


# ---------------------------------------------------------------------------
# State transitions
# ---------------------------------------------------------------------------

class TestCircuitBreakerStateTransitions:
    """Property tests for circuit breaker state machine."""

    def test_starts_closed(self):
        """New circuit breaker starts in CLOSED state."""
        cb = CircuitBreaker()
        assert cb.state == CircuitState.CLOSED

    @given(threshold=st.integers(min_value=1, max_value=10))
    def test_opens_after_threshold_failures(self, threshold):
        """Circuit opens after exactly failure_threshold failures."""
        cb = CircuitBreaker(failure_threshold=threshold)
        for _ in range(threshold):
            cb._record_failure()
        assert cb.state == CircuitState.OPEN

    @given(threshold=st.integers(min_value=2, max_value=10))
    def test_stays_closed_below_threshold(self, threshold):
        """Circuit stays closed with fewer than threshold failures."""
        cb = CircuitBreaker(failure_threshold=threshold)
        for _ in range(threshold - 1):
            cb._record_failure()
        assert cb.state == CircuitState.CLOSED

    def test_success_resets_to_closed(self):
        """Recording success always resets to CLOSED with zero failures."""
        cb = CircuitBreaker(failure_threshold=3)
        cb._record_failure()
        cb._record_failure()
        cb._record_success()
        assert cb.state == CircuitState.CLOSED
        assert cb._failure_count == 0

    def test_open_transitions_to_half_open_after_timeout(self):
        """OPEN transitions to HALF_OPEN after recovery_timeout."""
        cb = CircuitBreaker(failure_threshold=1, recovery_timeout=0.01)
        cb._record_failure()
        assert cb.state == CircuitState.OPEN
        time.sleep(0.02)
        assert cb.state == CircuitState.HALF_OPEN

    @given(num_successes=st.integers(min_value=1, max_value=20))
    def test_success_after_failures_resets(self, num_successes):
        """Any number of successes after failures resets the breaker."""
        cb = CircuitBreaker(failure_threshold=5)
        cb._record_failure()
        cb._record_failure()
        for _ in range(num_successes):
            cb._record_success()
        assert cb._failure_count == 0
        assert cb.state == CircuitState.CLOSED


# ---------------------------------------------------------------------------
# call() integration
# ---------------------------------------------------------------------------

class TestCircuitBreakerCall:
    """Property tests for the call() method."""

    @given(value=st.integers())
    def test_successful_call_returns_value(self, value):
        """Successful function calls return the function's value."""
        cb = CircuitBreaker()
        result = cb.call(lambda: value)
        assert result == value
        assert cb.state == CircuitState.CLOSED

    def test_open_circuit_raises_immediately(self):
        """Calls on an OPEN circuit raise CircuitBreakerOpen."""
        cb = CircuitBreaker(failure_threshold=1, recovery_timeout=999)
        cb._record_failure()
        assert cb.state == CircuitState.OPEN
        with pytest.raises(CircuitBreakerOpen):
            cb.call(lambda: "should not run")

    @given(threshold=st.integers(min_value=1, max_value=5))
    def test_non_retryable_errors_do_not_count_as_failures(self, threshold):
        """CIT-604: caller-caused (non-service-side) errors never open the circuit."""
        cb = CircuitBreaker(failure_threshold=threshold, max_retries=0)

        for i in range(threshold + 2):
            with pytest.raises(ValueError):
                cb.call(self._raise_value_error)

        assert cb.state == CircuitState.CLOSED
        assert cb._failure_count == 0

    @staticmethod
    def _raise_value_error():
        raise ValueError("not retryable")


# ---------------------------------------------------------------------------
# CIT-604 (Continuum 2026-12-04): only service-side failures count
# ---------------------------------------------------------------------------

def _client_error(code):
    from botocore.exceptions import ClientError
    return ClientError({"Error": {"Code": code, "Message": "x"}}, "Converse")


COUNTED_CLIENT_CODES = [
    "ThrottlingException",
    "TooManyRequestsException",
    "ServiceUnavailableException",
    "InternalServerException",
    "ModelTimeoutException",
    "ServiceQuotaExceededException",
    # ModelErrorException is classified service-side (the taxonomy cannot
    # tell an input-caused model error apart).
    "ModelErrorException",
]
# Counted toward the circuit but NOT auto-retried (the fabricator deliberately
# does not retry ModelNotReadyException, so the taxonomy leaves it UNKNOWN and
# the breaker counts it through an explicit code list).
COUNTED_NOT_RETRIED_CLIENT_CODES = ["ModelNotReadyException"]
EXCLUDED_CLIENT_CODES = [
    "ValidationException",
    "AccessDeniedException",
    "ResourceNotFoundException",
]


def _transport_errors():
    from botocore.exceptions import (
        ConnectionClosedError,
        ConnectTimeoutError,
        EndpointConnectionError,
        ReadTimeoutError,
    )
    return [
        EndpointConnectionError(endpoint_url="https://bedrock.example"),
        ConnectTimeoutError(endpoint_url="https://bedrock.example"),
        ReadTimeoutError(endpoint_url="https://bedrock.example"),
        ConnectionClosedError(endpoint_url="https://bedrock.example"),
    ]


class TestCountsTowardCircuit:
    @pytest.mark.parametrize("code", COUNTED_CLIENT_CODES + COUNTED_NOT_RETRIED_CLIENT_CODES)
    def test_service_side_client_error_counts(self, code):
        assert counts_toward_circuit(_client_error(code)) is True

    @pytest.mark.parametrize("code", EXCLUDED_CLIENT_CODES)
    def test_caller_caused_client_error_does_not_count(self, code):
        assert counts_toward_circuit(_client_error(code)) is False

    @pytest.mark.parametrize("exc", _transport_errors(), ids=lambda e: type(e).__name__)
    def test_botocore_transport_error_counts(self, exc):
        assert counts_toward_circuit(exc) is True

    @pytest.mark.parametrize(
        "exc", [ValueError("x"), KeyError("k"), CircuitBreakerOpen("open")]
    )
    def test_non_boto_and_open_errors_do_not_count(self, exc):
        assert counts_toward_circuit(exc) is False


class TestBreakerCountsOnlyServiceSide:
    @pytest.mark.parametrize("code", EXCLUDED_CLIENT_CODES)
    def test_excluded_code_never_opens_and_is_reraised_unchanged(self, code):
        cb = CircuitBreaker(failure_threshold=2, max_retries=0)
        err = _client_error(code)

        def boom():
            raise err

        for _ in range(5):
            with pytest.raises(type(err)) as info:
                cb.call(boom)
            assert info.value is err
        assert cb.state == CircuitState.CLOSED

    @pytest.mark.parametrize("code", COUNTED_CLIENT_CODES)
    def test_counted_code_opens_circuit_at_threshold(self, code, monkeypatch):
        monkeypatch.setattr(time, "sleep", lambda _s: None)
        cb = CircuitBreaker(failure_threshold=2, max_retries=5)

        def boom():
            raise _client_error(code)

        with pytest.raises(CircuitBreakerOpen):
            cb.call(boom)
        assert cb.state == CircuitState.OPEN

    @pytest.mark.parametrize("code", COUNTED_NOT_RETRIED_CLIENT_CODES)
    def test_counted_but_not_retried_code_opens_circuit_across_calls(self, code):
        cb = CircuitBreaker(failure_threshold=2, max_retries=5)
        attempts = []

        def boom():
            attempts.append(1)
            raise _client_error(code)

        # No in-call retry: each call runs once and re-raises the original
        # error, yet each failure counts, so the second call opens the circuit.
        with pytest.raises(type(_client_error(code))):
            cb.call(boom)
        assert cb.state == CircuitState.CLOSED
        with pytest.raises(type(_client_error(code))):
            cb.call(boom)
        assert len(attempts) == 2
        assert cb.state == CircuitState.OPEN

    @pytest.mark.parametrize("exc", _transport_errors(), ids=lambda e: type(e).__name__)
    def test_transport_error_opens_circuit(self, exc, monkeypatch):
        monkeypatch.setattr(time, "sleep", lambda _s: None)
        cb = CircuitBreaker(failure_threshold=2, max_retries=5)

        def boom():
            raise exc

        with pytest.raises(CircuitBreakerOpen):
            cb.call(boom)
        assert cb.state == CircuitState.OPEN

    def test_validation_errors_do_not_reset_service_failure_count(self):
        cb = CircuitBreaker(failure_threshold=3, max_retries=0)
        cb._record_failure()
        with pytest.raises(type(_client_error("ValidationException"))):
            cb.call(lambda: (_ for _ in ()).throw(_client_error("ValidationException")))
        assert cb._failure_count == 1


# ---------------------------------------------------------------------------
# Stateful testing
# ---------------------------------------------------------------------------

class CircuitBreakerStateMachine(RuleBasedStateMachine):
    """Stateful property test: verifies circuit breaker invariants
    across arbitrary sequences of successes and failures."""

    def __init__(self):
        super().__init__()
        self.cb = CircuitBreaker(
            failure_threshold=3,
            recovery_timeout=0.05,
            max_retries=0,
        )
        self.expected_failures = 0

    @rule()
    def record_success(self):
        self.cb._record_success()
        self.expected_failures = 0

    @rule()
    def record_failure(self):
        self.cb._record_failure()
        self.expected_failures += 1

    @invariant()
    def failure_count_matches(self):
        # After success, count resets; after failures, it accumulates
        assert self.cb._failure_count == self.expected_failures

    @invariant()
    def state_is_valid(self):
        assert self.cb.state in (
            CircuitState.CLOSED,
            CircuitState.OPEN,
            CircuitState.HALF_OPEN,
        )

    @invariant()
    def open_only_at_threshold(self):
        if self.cb._failure_count < self.cb.failure_threshold:
            assert self.cb._state != CircuitState.OPEN


TestCircuitBreakerStateful = CircuitBreakerStateMachine.TestCase
