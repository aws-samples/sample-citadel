"""Guard (CIT-598 follow-up): the Arbiter CI job runs an undefined-name check.

The CIT-598 defect was an undefined name that no test imported: pytest passed
while ``strands_compat.__all__`` named a symbol the module never bound. A
``pyflakes`` pass finds that class of defect statically. This module pins four
things so the check cannot silently drop out of CI:

1. ``.github/workflows/ci.yml`` has an ``arbiter`` job step that runs
   ``scripts/check-arbiter-undefined-names.sh``, after the dependency install
   step, with no ``continue-on-error`` or ``if:`` on the step or the job.
2. ``arbiter/requirements-ci.txt`` pins ``pyflakes`` to an exact version (the
   version is resolved from the registry, not typed from memory).
3. The script exits non-zero on an undefined name, an undefined name in
   ``__all__`` and a local used before assignment, and exits zero on clean
   code (including a module that binds its ``__all__`` names).
4. The ``arbiter/`` tree itself has no such finding today.

Unused imports are deliberately not gated: ~195 exist, many are re-exports or
import-for-side-effect test imports, and cleaning them is a separate change.
"""

from __future__ import annotations

import os
import re
import subprocess
import sys
from pathlib import Path

import yaml

_REPO = Path(__file__).resolve().parents[3]  # …/sample-citadel
_SCRIPT = _REPO / "scripts" / "check-arbiter-undefined-names.sh"
_WORKFLOW = _REPO / ".github" / "workflows" / "ci.yml"
_REQUIREMENTS_CI = _REPO / "arbiter" / "requirements-ci.txt"
_SCRIPT_REF = "scripts/check-arbiter-undefined-names.sh"


def _arbiter_job() -> dict:
    workflow = yaml.safe_load(_WORKFLOW.read_text())
    jobs = workflow["jobs"]
    assert "arbiter" in jobs, "ci.yml has no `arbiter` job"
    return jobs["arbiter"]


def _run_script(target: Path) -> subprocess.CompletedProcess[str]:
    env = {**os.environ, "PYTHON": sys.executable}
    return subprocess.run(
        ["bash", str(_SCRIPT), str(target)],
        capture_output=True,
        text=True,
        env=env,
        cwd=_REPO,
        timeout=50,
    )


def _check_steps(job: dict) -> list[tuple[int, dict]]:
    return [
        (i, step)
        for i, step in enumerate(job["steps"])
        if _SCRIPT_REF in str(step.get("run", ""))
    ]


# ── 1. CI wiring ─────────────────────────────────────────────────────────


def test_arbiter_job_runs_the_undefined_name_check() -> None:
    assert _check_steps(_arbiter_job()), (
        f"the `arbiter` job in ci.yml must run `bash {_SCRIPT_REF}`"
    )


def test_undefined_name_check_runs_after_dependencies_are_installed() -> None:
    job = _arbiter_job()
    install = [
        i
        for i, step in enumerate(job["steps"])
        if "pip install -r arbiter/requirements-ci.txt" in str(step.get("run", ""))
    ]
    checks = _check_steps(job)
    assert install and checks
    assert install[0] < checks[0][0], (
        "the undefined-name check must run after `pip install -r "
        "arbiter/requirements-ci.txt` (that is what installs pyflakes)"
    )


def test_undefined_name_check_cannot_be_skipped_or_ignored() -> None:
    job = _arbiter_job()
    assert "if" not in job, "the arbiter job must not have a job-level `if:`"
    assert not job.get("continue-on-error"), "the arbiter job must fail the check"
    for _, step in _check_steps(job):
        assert "if" not in step, "the check step must not have an `if:`"
        assert not step.get("continue-on-error"), (
            "the check step must not set `continue-on-error`"
        )
        assert "|| true" not in str(step.get("run", "")), (
            "the check step must not swallow its exit status"
        )


def test_pyflakes_is_pinned_in_requirements_ci() -> None:
    lines = [
        line.strip()
        for line in _REQUIREMENTS_CI.read_text().splitlines()
        if line.strip() and not line.lstrip().startswith("#")
    ]
    assert any(re.fullmatch(r"pyflakes==\d+(\.\d+)+", line) for line in lines), (
        "arbiter/requirements-ci.txt must pin pyflakes to an exact version "
        "(resolve it with `pip install pyflakes`, do not type it from memory)"
    )


# ── 2. The script's behaviour (bite) ─────────────────────────────────────


def test_script_fails_on_an_undefined_name(tmp_path: Path) -> None:
    (tmp_path / "bad.py").write_text("def f():\n    return missing_name\n")
    result = _run_script(tmp_path)
    assert result.returncode != 0
    assert "undefined name 'missing_name'" in result.stdout + result.stderr


def test_script_fails_on_an_undefined_name_in_all(tmp_path: Path) -> None:
    (tmp_path / "shim.py").write_text('__all__ = ["Gone"]\n')
    result = _run_script(tmp_path)
    assert result.returncode != 0
    assert "undefined name 'Gone' in __all__" in result.stdout + result.stderr


def test_script_fails_on_a_local_used_before_assignment(tmp_path: Path) -> None:
    (tmp_path / "late.py").write_text(
        "x = 1\n\n\ndef f():\n    y = x\n    x = 2\n    return y\n"
    )
    result = _run_script(tmp_path)
    assert result.returncode != 0
    assert "referenced before assignment" in result.stdout + result.stderr


def test_script_passes_clean_code_and_ignores_unused_imports(tmp_path: Path) -> None:
    (tmp_path / "ok.py").write_text("import os\n\n\ndef f():\n    return 1\n")
    result = _run_script(tmp_path)
    assert result.returncode == 0, result.stdout + result.stderr


def test_script_fails_when_pyflakes_cannot_run(tmp_path: Path) -> None:
    (tmp_path / "ok.py").write_text("x = 1\n")
    env = {**os.environ, "PYTHON": "/nonexistent/python"}
    result = subprocess.run(
        ["bash", str(_SCRIPT), str(tmp_path)],
        capture_output=True,
        text=True,
        env=env,
        cwd=_REPO,
        timeout=50,
    )
    assert result.returncode != 0, "a missing interpreter must not read as a clean pass"


# ── 3. The tree today ────────────────────────────────────────────────────


def test_arbiter_tree_has_no_undefined_names() -> None:
    result = _run_script(_REPO / "arbiter")
    assert result.returncode == 0, result.stdout + result.stderr
