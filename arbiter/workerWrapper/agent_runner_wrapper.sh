#!/bin/bash
# AWS_LAMBDA_EXEC_WRAPPER of the agent runner function (CIT-852).
#
# Lambda calls this script with the command that starts the managed Python
# runtime: the interpreter, its options, and last the runtime's own bootstrap
# script (the loop that keeps one process alive across invocations). Run the
# one-run bootstrap with the same interpreter instead, so the process that
# parses an event serves that one event and exits (see agent_runner_bootstrap.py).
# If the command is only the runtime's bootstrap, the interpreter is python3
# from PATH (the managed runtime puts its own first).
#
# Anything else is refused: starting the runtime's own loop would bring back the
# long-lived process that holds earlier tenants' credentials in its heap.
set -eu

args=("$@")
count=${#args[@]}
if [ "$count" -lt 1 ] || [[ "${args[$((count - 1))]##*/}" != bootstrap* ]]; then
  echo "agent runner wrapper: unexpected runtime command; refusing to start" >&2
  exit 1
fi

if [ "$count" -ge 2 ]; then
  interpreter=("${args[@]:0:$((count - 1))}")
else
  interpreter=(python3)
fi
exec "${interpreter[@]}" "${LAMBDA_TASK_ROOT:-/var/task}/agent_runner_bootstrap.py"
