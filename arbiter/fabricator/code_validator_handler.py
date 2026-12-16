"""Code validator Lambda (CIT-833).

Runs ``validate_generated_code`` on the agent code that a Code-tab save
sends, and returns what the validator said. It records nothing, reads nothing
and writes nothing: its execution role holds no grant beyond logs and traces.

Answers (never raises):
  {"status": "passed",   "findings": []}
  {"status": "findings", "findings": ["<the validator's message>"]}
  {"status": "error",    "findings": []}   # could not decide; not a pass

The caller treats ``error`` like an unreachable validator: the record says
"not checked". The code text is never logged.
"""

from __future__ import annotations

import logging

from code_validation import GeneratedCodeRejected, validate_generated_code

logger = logging.getLogger()
logger.setLevel(logging.INFO)

# Synchronous Lambda invocation carries at most 6 MB; stay well under it.
MAX_CODE_BYTES = 4 * 1024 * 1024

_ERROR = {"status": "error", "findings": []}


def lambda_handler(event, context):  # noqa: ARG001
    if not isinstance(event, dict):
        return dict(_ERROR)
    code = event.get("code")
    if not isinstance(code, str):
        return dict(_ERROR)
    if len(code.encode("utf-8", errors="replace")) > MAX_CODE_BYTES:
        return dict(_ERROR)
    try:
        validate_generated_code(code)
    except GeneratedCodeRejected as exc:
        return {"status": "findings", "findings": [str(exc)]}
    except Exception:  # noqa: BLE001 - a validator bug must read as "not checked"
        logger.error("code validator failed unexpectedly", exc_info=False)
        return dict(_ERROR)
    return {"status": "passed", "findings": []}
