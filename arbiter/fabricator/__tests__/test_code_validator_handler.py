"""CIT-833: the code validator Lambda that the Code-tab save calls.

The handler wraps ``validate_generated_code`` and nothing else. It answers
with one of three shapes: ``passed``, ``findings`` (the validator's refusal,
as text) or ``error`` (the handler could not decide). It never raises, so a
bad event cannot turn into an invocation error that the caller would read as
a pass.
"""

import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

from code_validator_handler import MAX_CODE_BYTES, lambda_handler  # noqa: E402


def test_clean_code_passes():
    out = lambda_handler({"code": "def handler(event, context):\n    return {}\n"}, None)
    assert out == {"status": "passed", "findings": []}


def test_refused_import_is_a_finding_with_the_validator_message():
    out = lambda_handler({"code": "import subprocess\n"}, None)
    assert out["status"] == "findings"
    assert len(out["findings"]) == 1
    assert "subprocess" in out["findings"][0]


def test_syntax_error_is_a_finding():
    out = lambda_handler({"code": "def (:\n"}, None)
    assert out["status"] == "findings"
    assert "syntax" in out["findings"][0].lower()


def test_eval_builtin_is_a_finding():
    out = lambda_handler({"code": "x = eval('1')\n"}, None)
    assert out["status"] == "findings"


def test_missing_code_is_an_error_not_a_pass():
    assert lambda_handler({}, None) == {"status": "error", "findings": []}


def test_non_string_code_is_an_error_not_a_pass():
    assert lambda_handler({"code": 5}, None)["status"] == "error"


def test_non_dict_event_is_an_error_not_a_pass():
    assert lambda_handler("import os", None)["status"] == "error"


def test_oversized_code_is_an_error_not_a_pass():
    out = lambda_handler({"code": "x = 1\n" * (MAX_CODE_BYTES // 6 + 10)}, None)
    assert out["status"] == "error"


def test_unexpected_validator_exception_is_an_error(monkeypatch):
    import code_validator_handler as mod

    def boom(_source):
        raise RuntimeError("bug")

    monkeypatch.setattr(mod, "validate_generated_code", boom)
    assert mod.lambda_handler({"code": "x = 1\n"}, None)["status"] == "error"


def test_handler_does_not_log_the_code(caplog):
    secret = "AKIA_TEST_SECRET_MARKER"
    with caplog.at_level("DEBUG"):
        lambda_handler({"code": f"import subprocess  # {secret}\n"}, None)
    assert secret not in caplog.text
