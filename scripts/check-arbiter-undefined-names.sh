#!/usr/bin/env bash
# scripts/check-arbiter-undefined-names.sh [path]
#
# Static undefined-name check for the Arbiter Python tree (CIT-598 follow-up).
# Runs `python -m pyflakes <path>` (default: arbiter/) and fails when it
# reports an undefined name (including a name listed in __all__ that the
# module never binds) or a local read before assignment. pytest does not catch
# these when no test imports the offending path.
#
# Unused imports and the other pyflakes classes are not gated here: the tree
# has ~195 unused-import hits (re-exports, imports kept for side effects) and
# removing them is a separate change. Their count is printed for information.
#
# Env:
#   PYTHON   interpreter to use (default: python). It must have pyflakes
#            installed (arbiter/requirements-ci.txt pins it).
#
# Exit: 0 clean, 1 findings, 2 pyflakes could not run.
set -uo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TARGET="${1:-${REPO_ROOT}/arbiter}"
PYTHON_BIN="${PYTHON:-python}"

if ! "${PYTHON_BIN}" -c 'import pyflakes' >/dev/null 2>&1; then
  echo "ERROR: '${PYTHON_BIN}' cannot import pyflakes; install arbiter/requirements-ci.txt" >&2
  exit 2
fi

# pyflakes exits 1 when it has findings of any class, so its status is read
# below only to tell a crash (status > 1) from findings.
output="$("${PYTHON_BIN}" -m pyflakes "${TARGET}" 2>&1)"
status=$?
if [ "${status}" -gt 1 ]; then
  echo "ERROR: pyflakes failed to run (exit ${status}):" >&2
  echo "${output}" >&2
  exit 2
fi

gated="$(printf '%s\n' "${output}" | grep -E "undefined name|referenced before assignment" || true)"
unused="$(printf '%s\n' "${output}" | grep -c "imported but unused" || true)"

if [ -n "${gated}" ]; then
  echo "pyflakes found undefined names:" >&2
  echo "${gated}" >&2
  exit 1
fi

echo "OK: no undefined names (${unused} unused-import findings are not gated)."
