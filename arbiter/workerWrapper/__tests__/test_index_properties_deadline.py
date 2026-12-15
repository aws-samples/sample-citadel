"""Pin: the Hypothesis deadline must not gate test_batch_item_failures_is_list.

test_index_properties.py::TestLambdaHandlerBatchFailures::
test_batch_item_failures_is_list calls lambda_handler with process_event
patched out. The first example of a run pays one-off costs (log handler setup,
a cold CPU on a loaded host), so it can exceed Hypothesis's default 200 ms
deadline while a later example does not. Hypothesis then reports FlakyFailure
(DeadlineExceeded) and the whole-suite run fails although the property holds
(CIT-730; seen in a full `pytest arbiter/` run and
passing alone).

The property asserts on the return value only, so the wall-clock deadline adds
nothing to it. Repo convention for such property tests is
``@settings(..., deadline=None)``. This test reads the decorator from the
source, so it needs no import of the sibling file (pytest runs with
--import-mode=importlib and the sibling's imports are order-sensitive).
"""

import ast
import os

_SIBLING = os.path.join(os.path.dirname(os.path.abspath(__file__)), "test_index_properties.py")
_CLASS = "TestLambdaHandlerBatchFailures"
_TEST = "test_batch_item_failures_is_list"


def _settings_keywords():
    with open(_SIBLING, encoding="utf-8") as fh:
        tree = ast.parse(fh.read())
    for cls in (n for n in tree.body if isinstance(n, ast.ClassDef) and n.name == _CLASS):
        for fn in (n for n in cls.body if isinstance(n, ast.FunctionDef) and n.name == _TEST):
            for dec in fn.decorator_list:
                if isinstance(dec, ast.Call) and getattr(dec.func, "id", None) == "settings":
                    return {kw.arg: kw.value for kw in dec.keywords}
    raise AssertionError(f"{_CLASS}.{_TEST} with an @settings(...) decorator not found in {_SIBLING}")


def test_batch_item_failures_is_list_has_no_wall_clock_deadline():
    kws = _settings_keywords()
    assert "deadline" in kws, "@settings must set deadline explicitly (default 200 ms flakes on a cold first call)"
    assert isinstance(kws["deadline"], ast.Constant) and kws["deadline"].value is None


def test_batch_item_failures_is_list_keeps_its_example_count():
    # Removing the deadline must not be paid for by running fewer examples.
    kws = _settings_keywords()
    assert isinstance(kws["max_examples"], ast.Constant) and kws["max_examples"].value == 50
