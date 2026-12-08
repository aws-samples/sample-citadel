"""
Circuit breaker with exponential backoff and jitter for Bedrock API calls.

States:
  CLOSED   – requests flow normally; failures are counted.
  OPEN     – requests are rejected immediately for `recovery_timeout` seconds.
  HALF_OPEN – one probe request is allowed; success resets, failure re-opens.

Usage:
    breaker = CircuitBreaker()
    response = breaker.call(bedrock.converse, modelId=..., messages=...)
"""

import time
import random
import threading
from enum import Enum
from typing import Any, Callable

from common.failure_taxonomy import (
    classify,
    counts_toward_circuit as _taxonomy_counts_toward_circuit,
    is_auto_retryable,
)


class CircuitState(Enum):
    CLOSED = "CLOSED"
    OPEN = "OPEN"
    HALF_OPEN = "HALF_OPEN"


class CircuitBreakerOpen(Exception):
    """Raised when the circuit breaker is open and rejecting calls."""
    pass


def counts_toward_circuit(exc: BaseException) -> bool:
    """True iff ``exc`` is a service-side failure that may open the circuit.

    Only TRANSIENT, THROTTLE and TIMEOUT classes (per the failure taxonomy)
    count, plus ModelNotReadyException, which the taxonomy leaves UNKNOWN so
    the fabricator does not retry it but which still means the service is
    unhealthy. Caller-caused errors (ValidationException, AccessDeniedException,
    ResourceNotFoundException, ...) and unclassified errors never count, so one
    tenant's bad request cannot open the breaker shared by every tenant
    (CIT-604, Continuum 2026-12-04).
    """
    return _taxonomy_counts_toward_circuit(exc)


class CircuitBreaker:
    def __init__(
        self,
        failure_threshold: int = 3,
        recovery_timeout: float = 30.0,
        max_retries: int = 3,
        base_delay: float = 1.0,
        max_delay: float = 30.0,
    ):
        self.failure_threshold = failure_threshold
        self.recovery_timeout = recovery_timeout
        self.max_retries = max_retries
        self.base_delay = base_delay
        self.max_delay = max_delay
        # NO private retryable set (board task 9099b8cb): retryability is
        # decided by the unified failure taxonomy (classify + is_auto_retryable),
        # not a hardcoded tuple that could drift from the other consumers.

        self._state = CircuitState.CLOSED
        self._failure_count = 0
        self._last_failure_time: float = 0
        self._lock = threading.Lock()

    @property
    def state(self) -> CircuitState:
        with self._lock:
            if self._state == CircuitState.OPEN:
                if time.time() - self._last_failure_time >= self.recovery_timeout:
                    self._state = CircuitState.HALF_OPEN
            return self._state

    def _record_success(self) -> None:
        with self._lock:
            self._failure_count = 0
            self._state = CircuitState.CLOSED

    def _record_failure(self) -> None:
        with self._lock:
            self._failure_count += 1
            self._last_failure_time = time.time()
            if self._failure_count >= self.failure_threshold:
                self._state = CircuitState.OPEN
                print(
                    f"Circuit breaker OPEN after {self._failure_count} failures. "
                    f"Will recover after {self.recovery_timeout}s."
                )

    def _is_retryable(self, error: Exception) -> bool:
        """Retryability is the taxonomy's single disposition lookup — the
        breaker keeps NO private error-code set (board task 9099b8cb).
        ``classify`` extracts the botocore ``response['Error']['Code']`` first,
        then the exception type name, so a live Bedrock exception and an
        ``errorClass`` string on the node path classify identically."""
        return is_auto_retryable(classify(error))

    def _backoff_delay(self, attempt: int) -> float:
        """Exponential backoff with full jitter."""
        delay = min(self.base_delay * (2 ** attempt), self.max_delay)
        return random.uniform(0, delay)

    def call(self, fn: Callable[..., Any], *args: Any, **kwargs: Any) -> Any:
        """
        Invoke `fn` through the circuit breaker with retry + backoff.
        Raises CircuitBreakerOpen if the circuit is open.
        """
        current_state = self.state
        if current_state == CircuitState.OPEN:
            raise CircuitBreakerOpen(
                f"Circuit breaker is OPEN. Retry after {self.recovery_timeout}s."
            )

        last_error: Exception | None = None
        for attempt in range(self.max_retries + 1):
            try:
                result = fn(*args, **kwargs)
                self._record_success()
                return result
            except Exception as e:
                last_error = e
                # Caller-caused / unclassified errors are re-raised unchanged
                # and never count toward the circuit (CIT-604).
                if not counts_toward_circuit(e):
                    raise

                self._record_failure()

                if not self._is_retryable(e):
                    raise

                if self.state == CircuitState.OPEN:
                    raise CircuitBreakerOpen(
                        f"Circuit breaker tripped to OPEN after retryable error: {e}"
                    ) from e

                if attempt < self.max_retries:
                    delay = self._backoff_delay(attempt)
                    # The Bedrock error text can quote request content, so log the
                    # class and the first 200 characters only (CIT-717).
                    print(
                        f"Retryable error (attempt {attempt + 1}/{self.max_retries + 1}): "
                        f"{type(e).__name__}: {str(e)[:200]}. Retrying in {delay:.2f}s..."
                    )
                    time.sleep(delay)

        # All retries exhausted
        raise last_error  # type: ignore[misc]
