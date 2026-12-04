"""
Subprocess agent runner.

Executed by the worker wrapper as an isolated subprocess. Receives the
agent module path and request payload via stdin (JSON). Scoped AWS
credentials are injected into this process's environment by the parent
— they never touch the parent's os.environ.

Writes the agent response as a JSON line to stdout.
"""

import json
import logging
import sys
import os
import time
import inspect
import traceback
import importlib.util

logger = logging.getLogger(__name__)

# Valid stdlib logging level names accepted from AGENT_LOG_LEVEL. Restricted to
# the standard named levels (never a bare numeric string) so an operator typo
# fails closed to the default rather than silently no-op'ing logging.
_VALID_LOG_LEVEL_NAMES = frozenset({
    'CRITICAL', 'ERROR', 'WARNING', 'INFO', 'DEBUG', 'NOTSET',
})
_DEFAULT_LOG_LEVEL_NAME = 'INFO'


def _resolve_log_level() -> int:
    """Resolve the effective logging level from ``AGENT_LOG_LEVEL``.

    Defensive by contract: an unset, blank, or unrecognized value falls back
    to ``INFO`` rather than raising — a malformed operator-supplied value must
    never crash the agent subprocess (finding: tool-seam INFO logs never
    reached CloudWatch because nothing in this process configured a logging
    level, so Python's implicit root-logger default of WARNING silently
    dropped every INFO record from tool_idempotency_hook / governance_tool_hook
    / worker_governance).
    """
    raw = os.environ.get('AGENT_LOG_LEVEL', _DEFAULT_LOG_LEVEL_NAME)
    name = (raw or '').strip().upper()
    if name not in _VALID_LOG_LEVEL_NAMES:
        name = _DEFAULT_LOG_LEVEL_NAME
    return getattr(logging, name)


def _configure_logging() -> None:
    """Configure the subprocess's root logger so INFO records emitted by
    ``logging.getLogger(__name__)`` callers (tool_idempotency_hook.py,
    governance_tool_hook.py, worker_governance.py, ...) actually reach the
    parent's captured output — and, from there, CloudWatch.

    Root cause: this subprocess (launched by
    ``index.run_agent_in_subprocess`` via ``subprocess.run``) never called
    ``logging.basicConfig``/``setLevel`` anywhere, so every ``logger.info(...)``
    call across the tool-call seam was silently dropped by Python's implicit
    root-logger default (WARNING) — the log statements and their levels are
    NOT the bug and are deliberately left unchanged here.

    Writes to ``sys.stderr`` explicitly (never ``sys.stdout``, which is
    reserved for exactly one JSON response line consumed by
    ``index._interpret_agent_result``) so records land where
    ``index.run_agent_in_subprocess`` already reads and forwards subprocess
    output (``result.stderr`` -> ``print(f"[agent stderr] {result.stderr}")``,
    itself captured as the parent Lambda's stdout -> CloudWatch).

    Level is driven by ``AGENT_LOG_LEVEL`` (default ``INFO``), parsed
    defensively via ``_resolve_log_level`` so a bad value degrades to the
    default instead of raising. Idempotent: safe if ``main()`` is invoked more
    than once in the same interpreter (tests) — clears any handlers this
    function previously added instead of accumulating duplicates.
    """
    root = logging.getLogger()
    for handler in list(root.handlers):
        if getattr(handler, '_citadel_agent_log_handler', False):
            root.removeHandler(handler)

    handler = logging.StreamHandler(stream=sys.stderr)
    handler.setFormatter(logging.Formatter(
        '%(asctime)s %(levelname)s %(name)s %(message)s'
    ))
    handler._citadel_agent_log_handler = True  # marks ours for idempotent reconfig

    level = _resolve_log_level()
    root.addHandler(handler)
    root.setLevel(level)


# Module-global sink for usage records captured during this subprocess's
# lifetime. Reset per-process (one agent_runner.main() invocation == one
# subprocess), so callIndex is a simple monotonic counter starting at 0.
_CAPTURED_USAGE: list = []

# Structural agent-body failure marker (finding 56d763d4). ``agent_runner``
# writes this top-level key ONLY when the agent body raises, so a failed run
# is unambiguously distinguishable from a successful ``{"response": ...}``
# envelope. The consumer (``index.run_agent_in_subprocess`` /
# ``index._interpret_agent_result``) raises on its presence REGARDLESS of exit
# code, so an agent-body exception can never be laundered into a completed
# node result. Kept in lockstep with the mirror constant + defensive fallback
# in index.py (a parity test pins them equal).
AGENT_EXECUTION_FAILURE_MARKER = 'agentExecutionFailed'


class ContractError(TypeError):
    """Raised when an agent's entry function's signature is incompatible
    with the (event) / (event, context) invocation contract (fix/worker-
    agent-entrypoint-contract).

    Mirrors the structural failure-marker contract used elsewhere in this
    module: callers classify on the exception CLASS name ('ContractError'),
    so the message only needs to be informative for humans/logs.
    """


def _resolve_entry_function(module, candidate_names=('handler', 'main')):
    """Resolve the agent module's entry function and its name.

    Tries ``candidate_names`` in order (``handler`` first, matching the
    documented fabricator convention; ``main`` as a fallback for agents that
    expose a zero/one-arg ``main`` instead). Returns ``(name, function)``.
    Raises ``AttributeError`` if neither candidate exists, preserving the
    pre-fix behaviour of letting a missing entrypoint surface as a plain
    AttributeError from ``module.handler``.
    """
    for name in candidate_names:
        func = getattr(module, name, None)
        if func is not None:
            return name, func
    raise AttributeError(
        f"agent module exposes none of the expected entry functions "
        f"{candidate_names!r}"
    )


def _invoke_entry_function(func, request: dict):
    """Invoke ``func`` according to its ``inspect.signature`` (fix/worker-
    agent-entrypoint-contract).

    Dispatch rules, in order:
      * NAMED-PARAMETER-BY-KEY (the existing, documented fabricator
        convention — e.g. ``def handler(email_address: str)`` or
        ``def handler(x: int)``, where ``request`` carries that same key,
        e.g. ``{'email_address': ...}`` / ``{'x': 4}``, built from the
        agent's own ``llm_tool_schema``; see ``arbiter/fabricator/index.py``
        templates/examples). If ``inspect.Signature.bind(**request)``
        succeeds — i.e. every one of ``request``'s keys binds to a declared
        parameter (named positional-or-keyword, keyword-only, or **kwargs) —
        call ``func(**request)``. This is tried FIRST and takes priority
        over the positional rules below, because it is the pre-existing
        behaviour (``func(**request)`` unconditionally) for every shape it
        covers, and the positional rules must not regress it.
      * 0 required/positional params           -> ``func()``
      * 1 positional-or-keyword/positional param -> ``func(request)`` (the
        whole event/request dict as a single positional argument — this is
        the fix for the original defect: the prior unconditional
        ``module.handler(**request)`` raised
        ``TypeError: handler() missing 1 required positional argument: 'event'``
        whenever the single param's name did not match any key in
        ``request``, e.g. a workflow-style ``def handler(event)`` invoked
        with ``{'foo': 'bar'}`` — a shape the bind-by-key rule above
        necessarily cannot satisfy, since no key is named ``event``).
      * 2 such params                           -> ``func(request, None)``
        (event, context) — context has no real value available at this
        invocation seam, so ``None`` is passed; agents that only read
        attributes off it defensively are unaffected, agents that require a
        populated context are out of scope for this fix.
      * more than 2, or a signature using ``*args`` -> ``func(request, None)``
        if the signature can accept two positional arguments (i.e. accepts
        ``*args`` or has no more than 2 required params beyond what ``*args``
        covers); otherwise raise ``ContractError`` naming the signature.

    See the bind-by-key tests (named param preserved, event-shaped single
    param still receives the whole dict, two-param gets (event, None)) in
    ``test_agent_entrypoint_contract.py``.
    """
    sig = inspect.signature(func)
    params = list(sig.parameters.values())

    positional_kinds = (
        inspect.Parameter.POSITIONAL_ONLY,
        inspect.Parameter.POSITIONAL_OR_KEYWORD,
    )
    has_var_positional = any(
        p.kind == inspect.Parameter.VAR_POSITIONAL for p in params
    )
    positional_params = [p for p in params if p.kind in positional_kinds]

    if not params:
        return func()

    # Named-parameter-by-key fabricator convention, tried FIRST (see
    # docstring): if every key in `request` binds to a declared parameter of
    # `func` (named positional-or-keyword/keyword-only param, or absorbed by
    # **kwargs), call func(**request). inspect.Signature.bind raises
    # TypeError on any unresolvable/extra/missing-required argument, so this
    # is a precise "would **request actually satisfy this signature by
    # name" check rather than a guess. This preserves BOTH the pre-existing
    # **kwargs-only convention (`def handler(**kwargs)`) AND single/multi
    # named-scalar handlers (`def handler(x: int)`, `def handler(email_address: str)`)
    # exactly as they behaved under the old unconditional func(**request).
    try:
        sig.bind(**request)
    except TypeError:
        pass
    else:
        return func(**request)

    if len(positional_params) == 1 and not has_var_positional:
        return func(request)

    if len(positional_params) == 2 and not has_var_positional:
        return func(request, None)

    if has_var_positional:
        # A signature using *args (e.g. def handler(*args)) can accept the
        # 2-arg (event, context) call; bind() still enforces any OTHER
        # required named param, so this can legitimately raise TypeError,
        # which is reported as a ContractError naming the signature rather
        # than a bare TypeError.
        try:
            return func(request, None)
        except TypeError as exc:
            raise ContractError(
                f"entry function signature {sig} is incompatible with the "
                f"(event) / (event, context) invocation contract: {exc}"
            ) from exc

    # 3+ positional params with no *args (e.g. def handler(event, context,
    # extra) — or extra=None with a default; a default does not change the
    # ARITY the caller must satisfy under this 2-arg contract, so it is
    # NOT special-cased and still raises here) cannot be satisfied by the
    # (event) / (event, context) contract. Clear ContractError naming the
    # signature, per the task's explicit requirement, rather than a bare
    # TypeError from an under-supplied positional call.
    raise ContractError(
        f"entry function signature {sig} is incompatible with the "
        "(event) / (event, context) invocation contract: expected 0, 1, or "
        "2 positional parameters (or *args)."
    )



def build_failure_envelope(exc: BaseException, usage: list) -> dict:
    """Build the stdout envelope for an agent-body exception (finding 56d763d4).

    Carries the exception CLASS name (``errorClass`` — the key retry.py's
    failure-class ``should_retry`` matches on) and the human-readable
    diagnostic (``error``), plus any usage captured before the crash. The
    presence of the ``AGENT_EXECUTION_FAILURE_MARKER`` top-level key is the
    structural signal that this is a failure, not a success — it never appears
    in a successful ``{"response": ...}`` envelope.
    """
    return {
        AGENT_EXECUTION_FAILURE_MARKER: True,
        'errorClass': type(exc).__name__,
        'error': str(exc) or type(exc).__name__,
        'usage': usage if isinstance(usage, list) else [],
    }


# Governance/infrastructure refusal marker (finding be80ccd7). Distinct
# observability key so a governance-refusal failure envelope is
# distinguishable from an agent-body crash envelope — but it ALSO carries the
# shared AGENT_EXECUTION_FAILURE_MARKER, so the SAME structural guard in
# index._interpret_agent_result raises on it. That is how the "no
# completed-with-failure" guard is EXTENDED from the exception path to the
# tool-result path: a completed turn that hid a governance/infrastructure
# refusal is turned into a failure-marked envelope here and can never be
# laundered into a node.completed.
GOVERNANCE_REFUSAL_MARKER = 'governanceRefused'


def build_refusal_envelope(refusals: list, usage: list) -> dict:
    """Build the stdout failure envelope for governance/infrastructure refusals
    recorded during a turn that otherwise COMPLETED normally (finding
    be80ccd7).

    The envelope carries the SAME ``AGENT_EXECUTION_FAILURE_MARKER`` as an
    agent-body crash (so index._interpret_agent_result's structural guard
    raises regardless of exit code), plus:
      * ``errorClass`` — the FIRST refusal's LedgerError subclass name, the key
        retry.py's ``should_retry`` matches on. (First is deterministic and
        sufficient; a run is failed by the first gate refusal it hit.)
      * ``error`` — the refusal diagnostic(s).
      * ``GOVERNANCE_REFUSAL_MARKER`` — True, for observability.

    The caller must only invoke this when ``refusals`` is non-empty.
    """
    first = refusals[0]
    diagnostics = '; '.join(
        str(r.get('error') or r.get('errorClass') or 'governance refusal')
        for r in refusals
    )
    return {
        AGENT_EXECUTION_FAILURE_MARKER: True,
        GOVERNANCE_REFUSAL_MARKER: True,
        'errorClass': first.get('errorClass') or 'LedgerError',
        'error': diagnostics or 'governance/infrastructure refusal',
        'usage': usage if isinstance(usage, list) else [],
    }


# Tool-execution CRASH marker (finding 4595b730) — third arm of the failure
# discriminator. Distinct observability key so a tool-crash failure envelope is
# distinguishable from an infra/governance refusal (build_refusal_envelope) and
# an agent-body crash (build_failure_envelope), while ALSO carrying the shared
# AGENT_EXECUTION_FAILURE_MARKER so the SAME structural guard in
# index._interpret_agent_result raises regardless of exit code. This is how the
# "no completed-with-failure" guard is EXTENDED to a tool that RAISED (an
# exception escaped it) — as opposed to a tool that RETURNED a structured
# {"status":"error"} payload, which records nothing and completes the node.
TOOL_CRASH_MARKER = 'toolExecutionCrashed'


def build_tool_crash_envelope(crashes: list, usage: list) -> dict:
    """Build the stdout failure envelope for tool crashes recorded during a
    turn that otherwise COMPLETED normally (finding 4595b730).

    Same structural shape as ``build_refusal_envelope`` (carries
    ``AGENT_EXECUTION_FAILURE_MARKER`` so the parent's guard raises, plus the
    FIRST crash's exception class as the retry.py classification key and the
    joined diagnostics), but flagged with ``TOOL_CRASH_MARKER`` rather than
    ``GOVERNANCE_REFUSAL_MARKER`` so the three failure classes stay distinct in
    observability. The caller must only invoke this when ``crashes`` is
    non-empty.
    """
    first = crashes[0]
    diagnostics = '; '.join(
        str(c.get('error') or c.get('errorClass') or 'tool execution crash')
        for c in crashes
    )
    return {
        AGENT_EXECUTION_FAILURE_MARKER: True,
        TOOL_CRASH_MARKER: True,
        'errorClass': first.get('errorClass') or 'ToolExecutionError',
        'error': diagnostics or 'tool execution crashed',
        'usage': usage if isinstance(usage, list) else [],
    }

# Ordered candidate method names probed on strands.models.BedrockModel to
# find the response-producing seam to wrap. Multiple candidates survive a
# strands rename of the primary method without requiring a code change here.
_USAGE_CAPTURE_SEAM_CANDIDATES = ('converse', 'stream', 'structured_output')


def _usage_builder():
    """Return the canonical ``build_usage_record`` helper.

    Imported defensively: the worker Lambda bundle currently ships only
    ``arbiter/workerWrapper/`` (see the ``tools_config``/``workflow_contract``
    deferred-bundling notes elsewhere in this package), so
    ``arbiter/common/usage.py`` may not be present at runtime yet. We first
    try adding the project root to ``sys.path`` and importing the canonical
    module; if that fails we fall back to an inline mirror with the same
    contract so capture still works pending the bundling follow-up.
    """
    _here = os.path.dirname(os.path.abspath(__file__))
    _project_root = os.path.dirname(os.path.dirname(_here))
    if _project_root not in sys.path:
        sys.path.insert(0, _project_root)

    try:
        from common.usage import build_usage_record  # type: ignore[import-not-found]
        return build_usage_record
    except ImportError as exc:
        sys.stderr.write(
            f'[agent_runner] WARN canonical usage module unavailable, '
            f'using inline mirror: {exc}\n'
        )

        def _inline_build_usage_record(
            *, model_id, input_tokens, output_tokens, latency_ms,
            call_index, source, captured_at=None, total_tokens=None,
            bedrock_request_id=None,
        ):
            import datetime as _dt

            def _nn_int(value):
                try:
                    if isinstance(value, bool):
                        return 1 if value else 0
                    if isinstance(value, (int, float)):
                        if isinstance(value, float) and (value != value or value in (float('inf'), float('-inf'))):
                            return 0
                        coerced = int(value)
                    elif isinstance(value, str):
                        coerced = int(float(value.strip()))
                    else:
                        return 0
                except (TypeError, ValueError, OverflowError):
                    return 0
                return max(0, coerced)

            if source not in ('worker', 'supervisor'):
                raise ValueError(f'invalid usage record source {source!r}')

            record = {
                'modelId': model_id if isinstance(model_id, str) and model_id else '',
                'inputTokens': _nn_int(input_tokens),
                'outputTokens': _nn_int(output_tokens),
                'latencyMs': _nn_int(latency_ms),
                'callIndex': _nn_int(call_index),
                'capturedAt': captured_at or _dt.datetime.now(_dt.timezone.utc).isoformat(),
                'source': source,
            }
            if total_tokens is not None:
                record['totalTokens'] = _nn_int(total_tokens)
            if isinstance(bedrock_request_id, str) and bedrock_request_id:
                record['bedrockRequestId'] = bedrock_request_id
            return record

        return _inline_build_usage_record


def _extract_usage_from_response(resp):
    """Best-effort ``(inputTokens, outputTokens, totalTokens)`` extraction
    from a non-streaming Converse-shaped dict result. Never raises —
    returns ``(0, 0, None)`` on any non-conforming shape.
    """
    try:
        if not isinstance(resp, dict):
            return (0, 0, None)
        usage = resp.get('usage')
        if not isinstance(usage, dict):
            return (0, 0, None)

        def _nn_int(value):
            try:
                return max(0, int(value))
            except (TypeError, ValueError):
                return 0

        input_tokens = _nn_int(usage.get('inputTokens'))
        output_tokens = _nn_int(usage.get('outputTokens'))
        raw_total = usage.get('totalTokens')
        total_tokens = _nn_int(raw_total) if raw_total is not None else None
        return (input_tokens, output_tokens, total_tokens)
    except Exception as exc:  # noqa: BLE001 — extraction must never raise
        sys.stderr.write(
            f'[agent_runner] WARN usage extraction failed: {exc}\n'
        )
        return (0, 0, None)


def _extract_request_id_from_response(resp):
    """Best-effort Bedrock request-id extraction from a Converse-shaped
    dict result, per SDK: ``resp['ResponseMetadata']['RequestId']``.

    VERIFY-then-degrade: the installed strands version's dict result shape
    is not guaranteed to carry ``ResponseMetadata`` the way a raw boto3
    Converse response does (strands may wrap/strip it) — this extractor
    checks defensively for the field and returns ``None`` when absent,
    rather than assuming its presence. Never raises, never fabricates.
    """
    try:
        if not isinstance(resp, dict):
            return None
        metadata = resp.get('ResponseMetadata')
        if not isinstance(metadata, dict):
            return None
        request_id = metadata.get('RequestId')
        return request_id if isinstance(request_id, str) and request_id else None
    except Exception as exc:  # noqa: BLE001 — extraction must never raise
        sys.stderr.write(
            f'[agent_runner] WARN request-id extraction failed: {exc}\n'
        )
        return None


def _wrap_streaming_usage_capture(event_iterator, model_id, start_time, build_record):
    """Passthrough generator wrapping a streaming response iterator.

    Yields every event unchanged; inspects each event's ``metadata.usage``
    (when present) to capture usage at stream completion. Any inspection
    failure is swallowed with a WARN — the underlying stream is never
    disrupted by capture bookkeeping.
    """
    last_usage = None
    last_request_id = None
    try:
        for event in event_iterator:
            try:
                if isinstance(event, dict):
                    metadata = event.get('metadata')
                    if isinstance(metadata, dict) and isinstance(metadata.get('usage'), dict):
                        last_usage = metadata['usage']
                    # Per-event metadata may also carry response-metadata
                    # style request-id fields on some strands streaming
                    # shapes. Best-effort: keep the last non-empty id seen
                    # (mirrors last_usage's "last wins" semantics), never
                    # fabricated when absent.
                    extracted_id = _extract_request_id_from_response(
                        {'ResponseMetadata': metadata.get('ResponseMetadata')}
                        if isinstance(metadata, dict) and isinstance(metadata.get('ResponseMetadata'), dict)
                        else {}
                    )
                    if extracted_id:
                        last_request_id = extracted_id
            except Exception as exc:  # noqa: BLE001 — never break the stream
                sys.stderr.write(
                    f'[agent_runner] WARN streaming usage inspection failed: {exc}\n'
                )
            yield event
    finally:
        try:
            input_tokens, output_tokens, total_tokens = _extract_usage_from_response(
                {'usage': last_usage} if last_usage else {}
            )
            latency_ms = int((time.perf_counter() - start_time) * 1000)
            record = build_record(
                model_id=model_id,
                input_tokens=input_tokens,
                output_tokens=output_tokens,
                latency_ms=latency_ms,
                call_index=len(_CAPTURED_USAGE),
                source='worker',
                total_tokens=total_tokens,
                bedrock_request_id=last_request_id,
            )
            _CAPTURED_USAGE.append(record)
        except Exception as exc:  # noqa: BLE001 — capture must never raise
            sys.stderr.write(
                f'[agent_runner] WARN streaming usage capture failed: {exc}\n'
            )


def _install_usage_capture():
    """Patch ``strands.models.BedrockModel``'s response-producing method to
    append a ``source='worker'`` usage record to the module-global
    ``_CAPTURED_USAGE`` list after every call.

    Discovers the seam method by name from ``_USAGE_CAPTURE_SEAM_CANDIDATES``
    to survive strands renames. Wraps both a non-streaming dict result and a
    streaming event iterator (inspected via a passthrough generator).
    Latency is timed with ``perf_counter``; ``model_id`` prefers the
    ``MODEL_OVERRIDE`` env var (mirroring ``_install_model_override``'s
    precedence) and falls back to the instance's ``model_id`` attribute.

    Every capture step is wrapped in ``except Exception`` -> WARN-to-stderr
    + continue. Capture must never raise into ``main()`` and must never
    alter the response returned to the caller.

    Graceful degrade when ``strands``/``BedrockModel`` cannot be imported,
    or when none of the candidate seam methods exist on ``BedrockModel``:
    WARN to stderr and return False.

    Returns True when the patch was installed, False otherwise.
    """
    try:
        import strands  # type: ignore[import-not-found]  # noqa: F401
        from strands import models as _sm
    except ImportError as exc:
        sys.stderr.write(
            f'[agent_runner] WARN usage capture skipped — '
            f'strands unavailable: {exc}\n'
        )
        return False

    Bedrock = getattr(_sm, 'BedrockModel', None)
    if Bedrock is None:
        sys.stderr.write(
            '[agent_runner] WARN usage capture skipped — '
            'strands.models.BedrockModel unavailable\n'
        )
        return False

    seam_name = None
    for candidate in _USAGE_CAPTURE_SEAM_CANDIDATES:
        if hasattr(Bedrock, candidate):
            seam_name = candidate
            break

    if seam_name is None:
        sys.stderr.write(
            '[agent_runner] WARN usage capture skipped — no known '
            f'response-producing method found on BedrockModel '
            f'(tried {_USAGE_CAPTURE_SEAM_CANDIDATES})\n'
        )
        return False

    build_record = _usage_builder()
    original_method = getattr(Bedrock, seam_name)

    def _capturing_method(self, *args, **kwargs):
        start_time = time.perf_counter()
        result = original_method(self, *args, **kwargs)

        try:
            model_id = os.environ.get('MODEL_OVERRIDE') or getattr(self, 'model_id', None) or ''
        except Exception as exc:  # noqa: BLE001 — never break the call
            sys.stderr.write(
                f'[agent_runner] WARN usage capture model_id lookup failed: {exc}\n'
            )
            model_id = ''

        # Streaming case: result is a generator/iterator, not a dict. Wrap
        # it in a passthrough generator that captures usage at completion
        # without altering the yielded events.
        if hasattr(result, '__next__') or (hasattr(result, '__iter__') and not isinstance(result, (dict, list, str, bytes))):
            return _wrap_streaming_usage_capture(result, model_id, start_time, build_record)

        try:
            input_tokens, output_tokens, total_tokens = _extract_usage_from_response(result)
            request_id = _extract_request_id_from_response(result)
            latency_ms = int((time.perf_counter() - start_time) * 1000)
            record = build_record(
                model_id=model_id,
                input_tokens=input_tokens,
                output_tokens=output_tokens,
                latency_ms=latency_ms,
                call_index=len(_CAPTURED_USAGE),
                source='worker',
                total_tokens=total_tokens,
                bedrock_request_id=request_id,
            )
            _CAPTURED_USAGE.append(record)
        except Exception as exc:  # noqa: BLE001 — capture must never raise
            sys.stderr.write(
                f'[agent_runner] WARN usage capture failed for non-streaming '
                f'response: {exc}\n'
            )

        return result

    setattr(Bedrock, seam_name, _capturing_method)
    return True


def _read_dispatch_generation():
    """Parse ``CITADEL_DISPATCH_GENERATION`` to an int, or None when unset/invalid.

    The step runner sets this only for a fenced workflow-node dispatch. A
    missing/non-integer value degrades to None -> the tool-call reserve is
    unfenced (exactly-once-within-attempt only), preserving back-compat for
    the supervisor task path and pre-fence dispatchers."""
    raw = os.environ.get('CITADEL_DISPATCH_GENERATION')
    if raw is None:
        return None
    try:
        return int(raw)
    except (TypeError, ValueError):
        return None


def _parse_breaker_targets_env():
    """Parse ``TOOL_BREAKER_TARGETS`` (a JSON object mapping tool NAME ->
    ``[targetKind, targetId]``) into ``{tool_name: BreakerTarget}``.

    Assembled server-side per dispatch (index.py) and delivered like
    DENIED_TOOLS — NEVER via the S3-hosted tool module. Fail-safe: any parse
    error yields an empty map (the breaker then resolves every tool to None and
    is skipped — the breaker is an availability optimisation, never fail the
    node on its account)."""
    raw = os.environ.get('TOOL_BREAKER_TARGETS')
    if not raw:
        return {}
    try:
        from governance.tool_breaker_logic import BreakerTarget
    except ImportError:
        return {}
    try:
        data = json.loads(raw)
    except (ValueError, TypeError):
        return {}
    if not isinstance(data, dict):
        return {}
    result = {}
    for name, spec in data.items():
        if isinstance(spec, (list, tuple)) and len(spec) == 2 and spec[0] and spec[1]:
            result[str(name)] = BreakerTarget(kind=str(spec[0]), target_id=str(spec[1]))
    return result


def _build_tool_breaker(execution_id, node_id):
    """Build the per-target ToolBreaker, or None when it is not configured.

    FAIL-OPEN by construction (D7): the breaker is an availability optimisation,
    not a security control, so — unlike governance/idempotency, which fail LOUD
    inside their envelope — a missing table, an unimportable breaker module, or
    an empty target map yields ``None`` (breaker skipped) and NEVER aborts the
    node."""
    breaker_table = os.environ.get('TOOL_BREAKER_TABLE')
    if not breaker_table:
        return None
    try:
        from tool_breaker_hook import ToolBreaker, build_transition_emitter
        from governance.tool_breaker_store import ToolBreakerStore, BreakerConfig
    except ImportError as exc:
        sys.stderr.write(
            f'[agent_runner] WARN tool breaker skipped (fail-open) — '
            f'module import failed: {exc}\n'
        )
        return None
    target_map = _parse_breaker_targets_env()
    if not target_map:
        return None  # no external-bound tools for this dispatch — nothing to gate
    org_id = os.environ.get('CITADEL_ORG_ID', '')
    emitter = build_transition_emitter(
        org_id=org_id,
        workflow_id=os.environ.get('CITADEL_WORKFLOW_ID', 'unknown-workflow'),
        agent_id=os.environ.get('CITADEL_AGENT_ID', 'unknown-agent'),
        event_bus_name=os.environ.get('COMPLETION_BUS_NAME') or None,
        eval_run_id=os.environ.get('CITADEL_EVAL_RUN_ID') or None,
    )
    store = ToolBreakerStore(
        table_name=breaker_table, org_id=org_id,
        config=BreakerConfig.from_env(), on_transition=emitter,
    )
    probe_owner = f"{execution_id or ''}#{node_id or ''}"
    return ToolBreaker(
        store=store,
        target_resolver=lambda name: target_map.get(name),
        probe_owner=probe_owner,
    )


def _build_constitution_gate(agent_id: str):
    """Build the constitution gate from the CITADEL_* env, or None when there
    is no execution context. Import failure aborts the node (fail-loud)."""
    try:
        from constitution_gate import build_constitution_gate_from_env
    except ImportError as exc:
        raise RuntimeError(
            'constitution gate REQUIRED but constitution_gate could not be '
            'imported in the agent_runner subprocess while a governance '
            'envelope is active (CITADEL_AGENT_ID set). Check that the worker '
            "bundle ships constitution_gate and the ArbiterCatalogLayer "
            f"'governance' package is on the subprocess PYTHONPATH: {exc}"
        ) from exc
    return build_constitution_gate_from_env(agent_id)


def _build_approval_decision_fn():
    """Return the ``(tool_name) -> ArbitrationDecision`` callback the
    REQUIRE_APPROVAL phase consults, or ``None`` when no decision source is
    wired (the phase is then a no-op and every call is implicitly PERMIT at
    that layer).

    The approval policy (CIT-031) does NOT use this seam: it has its own gate
    (:func:`_build_approval_policy_gate`) because a policy needs the call's
    arguments, the organisation and the enforcement mode, not just a tool name.
    This stays ``None`` in production; it remains so tests can inject a bare
    decision without a policy table.
    """
    return None


def _build_approval_policy_gate(agent_id: str, approved_call_keys):
    """Build the approval policy gate, or None when the phase is skipped.

    Skipped (None) unless the parent set ``CITADEL_APPROVAL_POLICIES`` (a policy
    table is configured) AND this is a workflow-node dispatch
    (``CITADEL_EXECUTION_ID``). The supervisor task path has no node to park and
    no snapshot, so it is not covered. FAIL-LOUD like the other controls: a gate
    that cannot be built must not silently disable itself.
    """
    if os.environ.get('CITADEL_APPROVAL_POLICIES') != '1':
        return None
    if not os.environ.get('CITADEL_EXECUTION_ID'):
        return None
    try:
        from approval_policy_gate import build_approval_policy_gate_from_env
    except ImportError as exc:
        raise RuntimeError(
            'approval policy gate REQUIRED but approval_policy_gate could not be '
            'imported in the agent_runner subprocess while a policy table is '
            f'configured (CITADEL_APPROVAL_POLICIES=1): {exc}'
        ) from exc
    return build_approval_policy_gate_from_env(agent_id, approved_call_keys)


def _read_approved_call_keys() -> set:
    """Calls a human already approved for this node, from the parent.

    ``CITADEL_APPROVED_TOOL_CALLS`` is a JSON list of call keys the worker
    parent read server-side from the execution row. Anything malformed is
    ignored: fewer approvals only means a call parks again, never that an
    unapproved call runs.
    """
    raw = os.environ.get('CITADEL_APPROVED_TOOL_CALLS', '')
    if not raw:
        return set()
    try:
        parsed = json.loads(raw)
    except (TypeError, ValueError):
        sys.stderr.write('[agent_runner] WARN CITADEL_APPROVED_TOOL_CALLS is not valid JSON; ignored\n')
        return set()
    if not isinstance(parsed, list):
        return set()
    return {
        k for k in parsed
        if isinstance(k, str) and len(k) == 64 and all(c in '0123456789abcdef' for c in k)
    }


def _install_tool_call_hooks():
    """Install the SINGLE composed ``BeforeToolCallEvent`` seam that applies
    layer-2 tool governance THEN tool-call idempotency (finding 027c4a89).

    Replaces the two former independent ``strands.Agent.__init__`` patches
    (``_install_governed_tool_handler`` targeting the removed ``tool_handler``
    kwarg, and ``_install_idempotency_hook``). Those two installers were the
    root cause: idempotency was re-ported to the hooks API while governance
    still targeted the dead kwarg and silently went inert. One installer +
    one ``ComposedToolHook`` (one callback) makes divergence impossible.

    Two independent envelopes:
      * governance active  ⇔ ``CITADEL_AGENT_ID`` set (both dispatch paths).
      * idempotency active ⇔ ``CITADEL_EXECUTION_ID`` AND ``CITADEL_NODE_ID``
        set (workflow-node path). Idempotency-active ⟹ governance-active.

    Back-compat: when NEITHER envelope is present, this is a silent no-op
    (agents run outside any envelope are unchanged) and returns False.

    FAIL-LOUD (finding 027c4a89 step 4): inside an ACTIVE envelope, a control
    that cannot install must ABORT the node — never degrade to a warning. A
    silently-skipped control lets a node run UNPROTECTED while looking
    protected. This now applies to governance too, matching the rule already
    enforced for idempotency. Raising exits the subprocess non-zero, which the
    workflow-node dispatch (``run_agent_in_subprocess`` ``raise_on_error=True``)
    turns into ``workflow.node.failed``.

    Returns True when the composed hook was installed, False on back-compat
    no-op.
    """
    agent_id = os.environ.get('CITADEL_AGENT_ID')
    execution_id = os.environ.get('CITADEL_EXECUTION_ID')
    node_id = os.environ.get('CITADEL_NODE_ID')
    governance_active = bool(agent_id)
    idempotency_active = bool(execution_id and node_id)

    if not governance_active and not idempotency_active:
        return False

    # FAIL-LOUD: strands must be importable to install ANY active control.
    try:
        import strands  # type: ignore[import-not-found]
    except ImportError as exc:
        raise RuntimeError(
            'tool-call governance/idempotency REQUIRED but strands is '
            'unavailable in the agent_runner subprocess while an active '
            'envelope is present (CITADEL_AGENT_ID and/or CITADEL_EXECUTION_ID'
            f'/CITADEL_NODE_ID set): {exc}'
        ) from exc

    _here = os.path.dirname(os.path.abspath(__file__))
    if _here not in sys.path:
        sys.path.insert(0, _here)

    governance = None
    if governance_active:
        # FAIL-LOUD: an uninstallable governance control inside its envelope
        # aborts the node (never a warning) — this is the finding-027c4a89 fix.
        try:
            from governance_tool_hook import GovernanceEvaluator
        except ImportError as exc:
            raise RuntimeError(
                'layer-2 tool governance REQUIRED but governance_tool_hook '
                'could not be imported in the agent_runner subprocess while a '
                'governance envelope is active (CITADEL_AGENT_ID set). This '
                'control must not silently disable itself — check that the '
                "ArbiterCatalogLayer 'governance'/'common' packages are on the "
                'subprocess PYTHONPATH (index.py propagates the parent '
                f'sys.path): {exc}'
            ) from exc
        approved_call_keys = _read_approved_call_keys()
        governance = GovernanceEvaluator(
            agent_id=agent_id or 'unknown-agent',
            workflow_id=os.environ.get('CITADEL_WORKFLOW_ID', 'unknown-workflow'),
            # ``denied_tools=None`` → read DENIED_TOOLS from env (single
            # env-parsing source of truth; the worker already merges static
            # deny-list + per-run forbiddenTools into DENIED_TOOLS).
            denied_tools=None,
            eval_run_id=os.environ.get('CITADEL_EVAL_RUN_ID') or None,
            # Approval-required tool gating (finding c947aa77). ``None`` →
            # read the OPT-IN APPROVAL_REQUIRED_TOOLS set from env (assembled
            # server-side per dispatch, like DENIED_TOOLS — never the S3 tool
            # module). The grant scope tuple is (org, workflow DEFINITION,
            # node, tool); executionId is the single-use consumption
            # attribution. All threaded via CITADEL_* env from
            # build_subprocess_env / the worker dispatch paths.
            approval_required_tools=None,
            org_id=os.environ.get('CITADEL_ORG_ID', ''),
            workflow_definition_id=os.environ.get('CITADEL_WORKFLOW_DEFINITION_ID', ''),
            execution_id=os.environ.get('CITADEL_EXECUTION_ID', ''),
            node_id=os.environ.get('CITADEL_NODE_ID', ''),
            # Constitution gate: evaluates each tool dispatch against the
            # governance constitution after the deny-list and approval gates.
            # None on the supervisor task path (no execution record to
            # evidence against). FAIL-LOUD like the other controls: a gate
            # that cannot be built must not silently disable itself.
            constitution_gate=_build_constitution_gate(agent_id or 'unknown-agent'),
            # REQUIRE_APPROVAL phase: the decision source (None = inert) and the
            # calls already approved for this node, so a re-dispatched node
            # resumes the approved call instead of parking on it again.
            governance_engine_decision_fn=_build_approval_decision_fn(),
            approved_call_keys=approved_call_keys,
            # Approval policies (CIT-031): runs right after the deny-list, ahead
            # of the breaker and the idempotency reserve. None = table unset.
            approval_policy_gate=_build_approval_policy_gate(
                agent_id or 'unknown-agent', approved_call_keys,
            ),
        )

    idempotency = None
    if idempotency_active:
        # FAIL-LOUD idempotency (unchanged intent from the former
        # _install_idempotency_hook): a fail-closed security control that
        # silently degrades would let a node duplicate side effects across a
        # watchdog re-dispatch while looking protected.
        try:
            from tool_idempotency_hook import IdempotencyToolHook
        except ImportError as exc:
            raise RuntimeError(
                'idempotency hook REQUIRED but tool_idempotency_hook could not '
                'be imported in the agent_runner subprocess while an '
                'idempotency envelope is active. This fail-closed security '
                'control must not silently disable itself — check that the '
                "ArbiterCatalogLayer 'governance'/'common' packages are on the "
                'subprocess PYTHONPATH (index.py propagates the parent '
                'sys.path) and that the worker bundle ships '
                f'tool_idempotency/tool_idempotency_hook: {exc}'
            ) from exc
        idempotency = IdempotencyToolHook(
            org_id=os.environ.get('CITADEL_ORG_ID', ''),
            execution_id=execution_id or '',
            node_id=node_id or '',
            dispatch_generation=_read_dispatch_generation(),
        )

    # The composed hook lives with the idempotency seam so both concerns share
    # one module and one BeforeToolCallEvent callback.
    try:
        from tool_idempotency_hook import ComposedToolHook
    except ImportError as exc:
        raise RuntimeError(
            'composed tool hook REQUIRED but tool_idempotency_hook could not '
            'be imported in the agent_runner subprocess while an active '
            f'envelope is present: {exc}'
        ) from exc

    composed = ComposedToolHook(
        governance=governance,
        idempotency=idempotency,
        breaker=_build_tool_breaker(execution_id, node_id),
    )

    # ── Public-API hook injection via subclass (replaces __init__ monkeypatch) ──
    #
    # Customer/fabricated agent code calls ``strands.Agent(...)`` directly,
    # without our governance hooks. We cannot modify that code, so we need an
    # interception point. The SDK (1.59+) accepts ``hooks=`` as a public
    # keyword argument — a list of HookProvider instances registered on the
    # agent's HookRegistry at construction.
    #
    # Rather than patching ``Agent.__init__`` (which couples to the
    # constructor's parameter list and is fragile across SDK versions), we
    # define a thin subclass that APPENDS our ComposedToolHook to whatever
    # ``hooks`` the caller passes, then delegates to ``super().__init__()``.
    # The subclass is swapped into ``strands.Agent`` before the agent module
    # is exec'd, so every ``Agent(...)`` call in the loaded module
    # transparently picks up the governance/idempotency/breaker hooks.
    #
    # Contract:
    #   - ``hooks=None`` (most common) → our hook is the sole hook.
    #   - ``hooks=[caller_hook, ...]`` → caller hooks preserved, ours appended.
    #   - Non-list hooks value → left untouched (strands validates it).
    #   - ``super().__init__()`` is the only call into the SDK → no signature
    #     coupling beyond the documented ``hooks`` kwarg.
    #
    # The subclass is module-scoped (not leaked outside this subprocess) and
    # is a proper ``isinstance(obj, strands.Agent)`` match because Python's
    # MRO makes the original Agent a base class.

    _OriginalAgent = strands.Agent

    class _GovernedAgent(_OriginalAgent):
        """Thin Agent subclass that injects governance hooks via the public
        ``hooks`` kwarg. See ``_install_tool_call_hooks`` docstring for the
        full design rationale."""

        def __init__(self, *args, **kwargs):
            existing = kwargs.get('hooks')
            caller_hook_count = len(existing) if isinstance(existing, list) else 0
            if existing is None:
                kwargs['hooks'] = [composed]
            elif isinstance(existing, list):
                kwargs['hooks'] = [*existing, composed]
            # A non-list caller hooks value is left untouched — strands
            # validates it; we never overwrite caller intent.
            super().__init__(*args, **kwargs)

            # Structured INFO log — same shape as other WorkerWrapper action
            # lines — emitted ONCE per Agent construction so operators can
            # confirm which governance hooks are active on each dispatch.
            hook_names = [
                type(p).__name__
                for p in (composed._governance, composed._idempotency, composed._breaker)
                if p is not None
            ]
            log_entry: dict = {
                'level': 'INFO',
                'component': 'WorkerWrapper',
                'action': 'governance_hooks_attached',
                'hookNames': hook_names,
                'callerHooksMerged': caller_hook_count,
            }
            if execution_id:
                log_entry['executionId'] = execution_id
            if node_id:
                log_entry['nodeId'] = node_id
            logger.info(json.dumps(log_entry))

    strands.Agent = _GovernedAgent
    return True


def _install_model_override():
    """Patch ``strands.models.BedrockModel.__init__`` to force ``model_id``.

    Overrides the model id for operator-selected per-agent overrides; a no-op
    unless ``MODEL_OVERRIDE`` is set in the subprocess environment. Runs inside
    the subprocess before the agent module is exec'd, so every ``BedrockModel``
    construction in the loaded module picks up the operator-selected id.

    Graceful degrade when ``strands`` (or its ``models`` submodule) cannot be
    imported, or when ``BedrockModel`` is absent: WARN to stderr and return
    False. A missing override layer must never halt an otherwise-valid agent.

    Returns True when the patch was installed, False otherwise.
    """
    override = os.environ.get('MODEL_OVERRIDE')
    if not override:
        return False

    try:
        import strands  # type: ignore[import-not-found]  # noqa: F401
        from strands import models as _sm
    except ImportError as exc:
        sys.stderr.write(
            f'[agent_runner] WARN model override skipped — '
            f'strands unavailable: {exc}\n'
        )
        return False

    Bedrock = getattr(_sm, 'BedrockModel', None)
    if Bedrock is None:
        return False

    original_init = Bedrock.__init__

    def _override_init(self, *args, **kwargs):
        kwargs['model_id'] = override
        return original_init(self, *args, **kwargs)

    Bedrock.__init__ = _override_init
    return True


def _drain_governance_refusals() -> list:
    """Drain the tool-call governance/infrastructure refusal sink (finding
    be80ccd7).

    The refusals are recorded by ``tool_idempotency_hook`` when the ledger gate
    raises a ``LedgerError`` during a tool call (strands swallows it into an
    error ToolResult, so the turn completes normally). Imported defensively:
    if the hook module is unavailable in this environment there can be no
    recorded refusals, so degrade to an empty list rather than failing the run.
    """
    try:
        from tool_idempotency_hook import drain_governance_refusals
    except ImportError:
        return []
    try:
        return drain_governance_refusals()
    except Exception as exc:  # noqa: BLE001 — draining must never break dispatch
        sys.stderr.write(
            f'[agent_runner] WARN governance-refusal drain failed: {exc}\n'
        )
        return []


def _drain_awaiting_approval() -> list:
    """Drain the park-signal sink (``governed_tool_handler``).

    The REQUIRE_APPROVAL phase records a held tool call there, inside THIS
    subprocess. The list cannot reach the worker parent any other way, so
    ``main`` writes it into the stdout envelope. Imported defensively: without
    the module nothing can have been recorded.
    """
    try:
        from governed_tool_handler import drain_awaiting_approval
    except ImportError:
        return []
    try:
        return drain_awaiting_approval()
    except Exception as exc:  # noqa: BLE001 — draining must never break dispatch
        sys.stderr.write(
            f'[agent_runner] WARN awaiting-approval drain failed: {exc}\n'
        )
        return []


def _drain_tool_crashes() -> list:
    """Drain the tool-execution CRASH sink (finding 4595b730).

    Populated by ``tool_idempotency_hook`` when an exception ESCAPES the real
    tool's ``stream()`` (a crash, distinct from a tool-RETURNED structured
    error). Imported defensively: if the hook module is unavailable there can be
    no recorded crashes, so degrade to an empty list rather than failing."""
    try:
        from tool_idempotency_hook import drain_tool_crashes
    except ImportError:
        return []
    try:
        return drain_tool_crashes()
    except Exception as exc:  # noqa: BLE001 — draining must never break dispatch
        sys.stderr.write(
            f'[agent_runner] WARN tool-crash drain failed: {exc}\n'
        )
        return []


def main():
    # Configure logging FIRST, before anything else in this subprocess emits
    # a log record (in particular before _install_tool_call_hooks() below,
    # which constructs the tool_idempotency_hook / governance_tool_hook
    # loggers). See _configure_logging's docstring for the root-cause and
    # why stderr is the correct destination.
    _configure_logging()

    # Read input from stdin (single JSON line)
    raw = sys.stdin.read()
    payload = json.loads(raw)

    module_path = payload['modulePath']
    request = payload.get('request', {})

    # Reset the per-process usage sink. In the real Lambda subprocess each
    # main() invocation IS the process lifetime (one exec per subprocess),
    # so this is a no-op in production; it exists so tests that call main()
    # repeatedly within one interpreter (or re-run this module) get a fresh
    # 0-based callIndex sequence each time rather than accumulating state.
    _CAPTURED_USAGE.clear()

    # Reset the per-process governance/infrastructure REFUSAL sink (finding
    # be80ccd7) so repeated in-process main() calls in tests start clean, and
    # so the post-turn drain below only ever observes THIS run's refusals. In
    # the real one-exec-per-process Lambda subprocess this is a no-op. Kept from
    # #84 because #84's post-turn refusal-drain machinery (build_refusal_envelope
    # + the drain block after module.handler) is part of this merged file.
    _drain_governance_refusals()
    # Reset the tool-execution CRASH sink too (finding 4595b730) — same
    # per-process hygiene so a prior in-process test run's crash can't leak into
    # this turn's post-turn drain.
    _drain_tool_crashes()
    # Same hygiene for the park-signal sink: a stale signal from an earlier
    # in-process run must not park this turn.
    _drain_awaiting_approval()

    # Install the SINGLE composed tool-call seam (finding 027c4a89): layer-2
    # tool governance THEN tool-call idempotency, at one BeforeToolCallEvent
    # callback, patched onto strands.Agent.__init__ BEFORE exec_module so every
    # Agent(...) in the loaded module picks it up. No-op when neither the
    # governance envelope (CITADEL_AGENT_ID) nor the idempotency envelope
    # (CITADEL_EXECUTION_ID + CITADEL_NODE_ID) is present. FAIL-LOUD (raises)
    # when an active envelope's control cannot install.
    #
    # MERGE (#84 ⋈ #85): this REPLACES the two former independent installers
    # (_install_governed_tool_handler + _install_idempotency_hook) that #84
    # called here. #85 removed those functions entirely: governance targeted the
    # strands 1.30.0-removed ``tool_handler`` kwarg and silently went inert,
    # which is the very defect finding 027c4a89 fixes. The refusal machinery
    # #84 added (build_refusal_envelope, the LedgerError catch in
    # tool_idempotency_hook, the post-turn drain) is ORTHOGONAL to which
    # installer runs and is preserved unchanged — an infrastructure LedgerError
    # from reserve/finalize still fails the node, while an intentional
    # governance POLICY denial (deny-before-reserve, no LedgerError, no ledger
    # row) completes the node with a durable DENY GovernanceFinding. See the
    # node-status decision documented on ComposedToolHook in
    # tool_idempotency_hook.py.
    _install_tool_call_hooks()

    # Overrides the model id for operator-selected per-agent overrides;
    # no-op unless MODEL_OVERRIDE is set in the subprocess environment.
    _install_model_override()

    # Wraps BedrockModel's response-producing method to capture per-call
    # token usage/latency into _CAPTURED_USAGE; degrades to a no-op (WARN
    # to stderr) when strands/BedrockModel/the seam method are unavailable.
    # Never alters the response and never raises into main().
    _install_usage_capture()

    # Load and execute the agent module
    spec = importlib.util.spec_from_file_location("agent_module", module_path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)

    entry_name, entry_func = _resolve_entry_function(module)
    try:
        entry_signature = str(inspect.signature(entry_func))
    except (TypeError, ValueError):
        entry_signature = '<unresolvable signature>'

    try:
        response = _invoke_entry_function(entry_func, request)
    except Exception as exc:  # noqa: BLE001 — mapped to a failure envelope below
        # DEFECT FIX (finding 56d763d4): an agent-body exception must NOT be
        # laundered into a successful ``response`` string. The old code did
        # ``response = f"Agent execution failed: {e}"`` and fell through to the
        # success print with exit 0, so the worker recorded a crashed run as
        # ``node.completed`` and the execution finalized ``completed`` —
        # starving retry.py's failure-class logic, the durable-execution
        # watchdog, and every downstream pass/fail consumer.
        #
        # fix/worker-agent-entrypoint-contract: an invocation error (the
        # agent's entry function raising, including a ContractError from an
        # incompatible signature) is logged with the FULL traceback plus the
        # resolved entrypoint name and its signature, alongside the existing
        # message — the original defect report showed only a single
        # structured log line and no traceback, which made a signature
        # mismatch like `handler() missing 1 required positional argument:
        # 'event'` nearly impossible to diagnose from logs alone. Nothing
        # already-sanitised elsewhere is sanitised further here.
        logger.error(
            'agent entry function invocation failed: %s: %s',
            type(exc).__name__, exc,
            extra={
                'traceback': ''.join(traceback.format_exception(
                    type(exc), exc, exc.__traceback__,
                )),
                'entrypoint': entry_name,
                'signature': entry_signature,
            },
        )
        #
        # Instead emit a FAILURE-MARKED envelope carrying the exception CLASS
        # (for retry classification) + the diagnostic message, and exit
        # non-zero. The marker is the structural signal the parent keys on to
        # raise regardless of raise_on_error, so no caller can turn a marked
        # payload into a completed result.
        sys.stdout.write(json.dumps(build_failure_envelope(exc, _CAPTURED_USAGE)))
        sys.stdout.flush()
        sys.exit(1)

    # The turn COMPLETED normally, but a tool call may have hit a governance /
    # infrastructure REFUSAL (a LedgerError from the idempotency/ledger gate)
    # that strands swallowed into an error-status ToolResult (finding
    # be80ccd7). Drain the refusal sink and, if any were recorded, emit a
    # failure-marked envelope INSTEAD of the success response so the node fails
    # with the refusal class (fed to retry.py) rather than being laundered into
    # node.completed. Domain-level tool errors record NO refusal and fall
    # through to the normal success envelope below.
    refusals = _drain_governance_refusals()
    if refusals:
        sys.stdout.write(json.dumps(build_refusal_envelope(refusals, _CAPTURED_USAGE)))
        sys.stdout.flush()
        sys.exit(1)

    # Third discriminator arm (finding 4595b730): a tool that RAISED (an
    # exception escaped it) is recorded in the crash sink. Drained AFTER the
    # refusal sink (infra/governance refusal is the more fundamental failure and
    # takes envelope priority); a bare tool crash still fails the node with the
    # crash CLASS fed to retry.py. A tool that RETURNED a structured
    # {"status":"error"} payload records nothing here and falls through to the
    # normal success envelope below (node COMPLETES).
    crashes = _drain_tool_crashes()
    if crashes:
        sys.stdout.write(json.dumps(build_tool_crash_envelope(crashes, _CAPTURED_USAGE)))
        sys.stdout.flush()
        sys.exit(1)

    # Write response as JSON to stdout. 'usage' is additive: an empty list
    # is legal and simply means no BedrockModel call was captured this run.
    #
    # Serialise dict/list returns as JSON so downstream consumers (the step
    # runner's condition evaluator in particular) can parse structured fields
    # out of the response string.  Plain strings are passed through as-is.
    # ``default=str`` handles non-serialisable values (e.g. datetime) without
    # raising.  The previous ``str(response)`` produced Python repr notation
    # (single quotes, no JSON compliance) which broke ``json.loads`` in the
    # condition evaluator — see fix/worker-json-output-and-condition-actual.
    if isinstance(response, (dict, list)):
        serialized_response = json.dumps(response, default=str)
    else:
        serialized_response = str(response)
    envelope = {"response": serialized_response, "usage": _CAPTURED_USAGE}
    # A tool call was held for approval (REQUIRE_APPROVAL): report EVERY held
    # call to the parent, which parks the node instead of completing it. This
    # is a governed outcome, not a failure, so the exit code stays 0. Drained
    # after the refusal and crash sinks, which take envelope priority.
    awaiting = _drain_awaiting_approval()
    if awaiting:
        envelope["awaitingApproval"] = awaiting
    print(json.dumps(envelope))


if __name__ == "__main__":
    main()
