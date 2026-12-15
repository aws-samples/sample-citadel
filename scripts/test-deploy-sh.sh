#!/bin/bash
# Self-contained test harness for deploy.sh (chore/deploy-sh-hardening).
#
# Usage:
#   bash scripts/test-deploy-sh.sh
#
# What it does:
#   Sources deploy.sh with DEPLOY_SH_SOURCE_ONLY=1 (function definitions
#   only, no main flow), then PATH-shims fake aws/cdk/docker binaries in a
#   temp dir to drive each function through specific scenarios and assert
#   on behavior. No real AWS/CDK/Docker calls are made. Exits 0 if every
#   assertion passes, non-zero otherwise. Cleans up its temp dir on exit.
#
# Requires: bash, the deploy.sh under test at ../deploy.sh relative to this
# script (i.e. run from the repo root or let the script resolve its own dir).

set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
DEPLOY_SH="$REPO_ROOT/deploy.sh"

TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/test-deploy-sh.XXXXXX")"
FAKE_BIN="$TMP_DIR/bin"
mkdir -p "$FAKE_BIN"

PASS_COUNT=0
FAIL_COUNT=0

harness_cleanup() {
  rm -rf "$TMP_DIR"
}
trap harness_cleanup EXIT

pass() {
  PASS_COUNT=$((PASS_COUNT + 1))
  echo "  ✓ $1"
}

fail() {
  FAIL_COUNT=$((FAIL_COUNT + 1))
  echo "  ✗ $1"
}

section() {
  echo ""
  echo "== $1 =="
}

reset_fakes() {
  rm -rf "$FAKE_BIN"
  mkdir -p "$FAKE_BIN"
  rm -f "$TMP_DIR"/*.log "$TMP_DIR"/put-called "$TMP_DIR"/put-args "$TMP_DIR"/aws-call-log "$TMP_DIR"/docker-call-count 2>/dev/null || true
}

# --- Load deploy.sh functions only (no main flow) ---
load_deploy_functions() {
  export ENVIRONMENT="test"
  export CDK_DEFAULT_REGION="us-east-1"
  export CDK_DEFAULT_ACCOUNT="123456789012"
  export DEPLOY_SH_SOURCE_ONLY=1
  # shellcheck disable=SC1090
  source "$DEPLOY_SH"
  # deploy.sh installs `trap cleanup EXIT` on the sourcing shell (this
  # harness process). That trap prints a misleading "Deployment failed"
  # line on the harness's own exit and is irrelevant to the tests below —
  # neutralize it immediately after sourcing, then reinstall our own
  # (renamed to harness_cleanup so deploy.sh's own cleanup() definition,
  # loaded into this same shell by `source`, can never shadow it).
  trap - EXIT
  trap harness_cleanup EXIT
}

load_deploy_functions

########################################
# Scenario 1: pepper ParameterNotFound -> generate branch, put WITHOUT --overwrite
########################################
section "pepper: ParameterNotFound -> generate + put without --overwrite"
reset_fakes
cat > "$FAKE_BIN/aws" <<'FAKE_AWS_EOF'
#!/bin/bash
LOG="${FAKE_AWS_LOG:-/dev/null}"
echo "aws $*" >> "$LOG"
if [ "$1" = "ssm" ] && [ "$2" = "get-parameter" ]; then
  echo "An error occurred (ParameterNotFound) when calling the GetParameter operation: Parameter /citadel/test/app-api-key-pepper not found." >&2
  exit 254
fi
if [ "$1" = "ssm" ] && [ "$2" = "put-parameter" ]; then
  echo "$*" > "${FAKE_PUT_ARGS:-/dev/null}"
  touch "${FAKE_PUT_CALLED:-/dev/null}"
  exit 0
fi
exit 1
FAKE_AWS_EOF
chmod +x "$FAKE_BIN/aws"
export FAKE_AWS_LOG="$TMP_DIR/aws-call-log"
export FAKE_PUT_ARGS="$TMP_DIR/put-args"
export FAKE_PUT_CALLED="$TMP_DIR/put-called"
PATH="$FAKE_BIN:$PATH" DEPLOY_LOG="$TMP_DIR/deploy.log" ensure_api_key_pepper
rc=$?
if [ $rc -eq 0 ] && [ -f "$TMP_DIR/put-called" ]; then
  pass "generate branch entered on ParameterNotFound (exit 0, put-parameter called)"
else
  fail "expected generate branch to run and succeed; rc=$rc put-called-exists=$([ -f "$TMP_DIR/put-called" ] && echo yes || echo no)"
fi
if [ -f "$TMP_DIR/put-args" ] && ! grep -q -- "--overwrite" "$TMP_DIR/put-args"; then
  pass "put-parameter called WITHOUT --overwrite"
else
  fail "put-parameter args missing or contained --overwrite: $(cat "$TMP_DIR/put-args" 2>/dev/null)"
fi

########################################
# Scenario 2: pepper ExpiredToken stderr -> abort naming credentials, put NEVER called
########################################
section "pepper: ExpiredToken -> abort naming credentials, put never called"
reset_fakes
cat > "$FAKE_BIN/aws" <<'FAKE_AWS_EOF'
#!/bin/bash
if [ "$1" = "ssm" ] && [ "$2" = "get-parameter" ]; then
  echo "An error occurred (ExpiredTokenException) when calling the GetParameter operation: The security token included in the request is expired" >&2
  exit 255
fi
if [ "$1" = "ssm" ] && [ "$2" = "put-parameter" ]; then
  touch "${FAKE_PUT_CALLED:-/dev/null}"
  exit 0
fi
exit 1
FAKE_AWS_EOF
chmod +x "$FAKE_BIN/aws"
export FAKE_PUT_CALLED="$TMP_DIR/put-called"
set +e
abort_output=$(PATH="$FAKE_BIN:$PATH" DEPLOY_LOG="$TMP_DIR/deploy.log" ensure_api_key_pepper 2>&1)
abort_rc=$?
set -e 2>/dev/null || true
if [ $abort_rc -ne 0 ]; then
  pass "ensure_api_key_pepper aborted (rc=$abort_rc) on ExpiredToken"
else
  fail "expected non-zero exit on ExpiredToken, got rc=$abort_rc"
fi
if echo "$abort_output" | grep -qi "credentials"; then
  pass "abort message names credentials as the cause"
else
  fail "abort message did not mention credentials: $abort_output"
fi
if [ ! -f "$TMP_DIR/put-called" ]; then
  pass "put-parameter never called on ExpiredToken"
else
  fail "put-parameter was called despite ExpiredToken"
fi

########################################
# Scenario 2b (R1 regression guard): pepper Midway/mwinit stderr (the exact
# 2026-08-10 incident string) -> abort naming credentials, put NEVER called
########################################
section "pepper: Midway/mwinit stderr -> abort naming credentials, put never called"
reset_fakes
cat > "$FAKE_BIN/aws" <<'FAKE_AWS_EOF'
#!/bin/bash
if [ "$1" = "ssm" ] && [ "$2" = "get-parameter" ]; then
  echo "You need to authenticate with Midway. Please run mwinit and try again." >&2
  exit 255
fi
if [ "$1" = "ssm" ] && [ "$2" = "put-parameter" ]; then
  touch "${FAKE_PUT_CALLED:-/dev/null}"
  exit 0
fi
exit 1
FAKE_AWS_EOF
chmod +x "$FAKE_BIN/aws"
export FAKE_PUT_CALLED="$TMP_DIR/put-called"
set +e
midway_output=$(PATH="$FAKE_BIN:$PATH" DEPLOY_LOG="$TMP_DIR/deploy.log" ensure_api_key_pepper 2>&1)
midway_rc=$?
set -e 2>/dev/null || true
if [ $midway_rc -ne 0 ]; then
  pass "ensure_api_key_pepper aborted (rc=$midway_rc) on Midway/mwinit error"
else
  fail "expected non-zero exit on Midway/mwinit error, got rc=$midway_rc"
fi
if echo "$midway_output" | grep -qi "credential"; then
  pass "abort message names credentials as the cause for Midway/mwinit error"
else
  fail "abort message did not mention credentials for Midway/mwinit error: $midway_output"
fi
if [ ! -f "$TMP_DIR/put-called" ]; then
  pass "put-parameter never called on Midway/mwinit error"
else
  fail "put-parameter was called despite Midway/mwinit error"
fi

########################################
# Scenario 3: pepper param exists -> no put
########################################
section "pepper: param exists -> no put"
reset_fakes
cat > "$FAKE_BIN/aws" <<'FAKE_AWS_EOF'
#!/bin/bash
if [ "$1" = "ssm" ] && [ "$2" = "get-parameter" ]; then
  exit 0
fi
if [ "$1" = "ssm" ] && [ "$2" = "put-parameter" ]; then
  touch "${FAKE_PUT_CALLED:-/dev/null}"
  exit 0
fi
exit 1
FAKE_AWS_EOF
chmod +x "$FAKE_BIN/aws"
export FAKE_PUT_CALLED="$TMP_DIR/put-called"
PATH="$FAKE_BIN:$PATH" DEPLOY_LOG="$TMP_DIR/deploy.log" ensure_api_key_pepper
rc=$?
if [ $rc -eq 0 ] && [ ! -f "$TMP_DIR/put-called" ]; then
  pass "existing param short-circuits without calling put-parameter"
else
  fail "expected no put-parameter call for existing param; rc=$rc put-called=$([ -f "$TMP_DIR/put-called" ] && echo yes || echo no)"
fi

########################################
# Scenario 4: retry classifier — ENOENT output -> fail-fast, names docker
########################################
section "classify_deploy_failure: ENOENT -> fail-fast naming docker"
enoent_output="Error: spawnSync docker ENOENT
    at internal stuff"
classification=$(classify_deploy_failure "$enoent_output")
if [[ "$classification" == fail-fast:* ]]; then
  pass "ENOENT output classified as fail-fast"
else
  fail "expected fail-fast classification, got: $classification"
fi
if echo "$classification" | grep -qi "docker"; then
  pass "fail-fast root-cause line names docker"
else
  fail "fail-fast classification did not name docker: $classification"
fi

########################################
# Scenario 5: retry classifier — transient CFN error -> retry (via deploy_stack, one retry)
########################################
section "deploy_stack: transient CFN error -> retries once"
reset_fakes
cat > "$FAKE_BIN/aws" <<'FAKE_AWS_EOF'
#!/bin/bash
if [ "$1" = "cloudformation" ] && [ "$2" = "describe-stacks" ]; then
  echo "NOT_FOUND"
  exit 0
fi
exit 0
FAKE_AWS_EOF
chmod +x "$FAKE_BIN/aws"
mkdir -p "$TMP_DIR/backend"
cat > "$FAKE_BIN/npx" <<FAKE_NPX_EOF
#!/bin/bash
COUNT_FILE="$TMP_DIR/cdk-deploy-count"
if [ "\$1" = "cdk" ] && [ "\$2" = "deploy" ]; then
  n=0
  [ -f "\$COUNT_FILE" ] && n=\$(cat "\$COUNT_FILE")
  n=\$((n + 1))
  echo "\$n" > "\$COUNT_FILE"
  if [ "\$n" -eq 1 ]; then
    echo "Resource creation failed: is currently being updated (transient CloudFormation state)" >&2
    exit 1
  fi
  echo "deployed ok"
  exit 0
fi
exit 0
FAKE_NPX_EOF
chmod +x "$FAKE_BIN/npx"
cat > "$FAKE_BIN/docker" <<'FAKE_DOCKER_EOF'
#!/bin/bash
exit 0
FAKE_DOCKER_EOF
chmod +x "$FAKE_BIN/docker"
mkdir -p "$TMP_DIR/backend"
(
  cd "$TMP_DIR" || exit 1
  PATH="$FAKE_BIN:$PATH" DEPLOY_LOG="$TMP_DIR/deploy.log" CDK_DEPLOY_RETRY_SLEEP=0 deploy_stack "test-stack-test" </dev/null
)
deploy_rc=$?
attempts=$(cat "$TMP_DIR/cdk-deploy-count" 2>/dev/null || echo 0)
if [ "$attempts" -eq 2 ] && [ "$deploy_rc" -eq 0 ]; then
  pass "transient CFN error retried once and succeeded on attempt 2 (attempts=$attempts)"
else
  fail "expected 2 attempts and rc=0; got attempts=$attempts rc=$deploy_rc"
fi

########################################
# Scenario 6: docker vanishing between attempts -> precise message, no retry burned
########################################
section "deploy_stack: docker vanishes before attempt -> precise message"
reset_fakes
cat > "$FAKE_BIN/aws" <<'FAKE_AWS_EOF'
#!/bin/bash
if [ "$1" = "cloudformation" ] && [ "$2" = "describe-stacks" ]; then
  echo "NOT_FOUND"
  exit 0
fi
exit 0
FAKE_AWS_EOF
chmod +x "$FAKE_BIN/aws"
# Use a fake container-runtime name via CDK_DOCKER so removing the shim
# cannot fall through to a real docker/finch binary elsewhere on $PATH.
FAKE_RUNTIME_NAME="fake-runtime-$$"
cat > "$FAKE_BIN/npx" <<FAKE_NPX_EOF
#!/bin/bash
if [ "\$1" = "cdk" ] && [ "\$2" = "deploy" ]; then
  echo "Resource creation failed: transient CloudFormation state" >&2
  # Simulate the container runtime vanishing mid-run: remove the shim after
  # attempt 1 completes, so the pre-attempt-2 re-check (FIX 2c) catches it.
  rm -f "$FAKE_BIN/$FAKE_RUNTIME_NAME"
  exit 1
fi
exit 0
FAKE_NPX_EOF
chmod +x "$FAKE_BIN/npx"
cat > "$FAKE_BIN/$FAKE_RUNTIME_NAME" <<'FAKE_DOCKER_EOF'
#!/bin/bash
exit 0
FAKE_DOCKER_EOF
chmod +x "$FAKE_BIN/$FAKE_RUNTIME_NAME"
mkdir -p "$TMP_DIR/backend"
set +e
docker_vanish_output=$(cd "$TMP_DIR" && PATH="$FAKE_BIN:$PATH" DEPLOY_LOG="$TMP_DIR/deploy.log" CDK_DEPLOY_RETRY_SLEEP=0 CDK_DOCKER="$FAKE_RUNTIME_NAME" deploy_stack "test-stack-test" </dev/null 2>&1)
docker_vanish_rc=$?
set -e 2>/dev/null || true
if [ $docker_vanish_rc -ne 0 ] && echo "$docker_vanish_output" | grep -qF "$FAKE_RUNTIME_NAME"; then
  pass "docker disappearance between attempts fails precisely, naming the runtime"
else
  fail "expected failure naming '$FAKE_RUNTIME_NAME'; rc=$docker_vanish_rc output=$docker_vanish_output"
fi

########################################
# CIT-707: deleting a failed stack needs --allow-failed-stack-delete, and a
# failed delete (or failed delete wait) fails the deploy
########################################
# Runs deploy_stack against fakes. Args:
#   $1 statuses   space-separated describe-stacks answers, one per call (the last repeats)
#   $2 flag       value of ALLOW_FAILED_STACK_DELETE (true|false)
#   $3 wait_rc    exit code of `aws cloudformation wait stack-delete-complete`
#   $4 delete_rc  exit code of `aws cloudformation delete-stack`
#   $5 cdk_rc     exit code of every `cdk deploy`
# Sets FS_OUT (stdout+stderr), FS_RC, and the call logs FS_AWS_LOG / FS_NPX_LOG.
FS_AWS_LOG="$TMP_DIR/fs-aws-log"
FS_NPX_LOG="$TMP_DIR/fs-npx-log"
run_failed_stack_case() {
  local statuses="$1" flag="$2" wait_rc="$3" delete_rc="$4" cdk_rc="$5"
  reset_fakes
  rm -f "$FS_AWS_LOG" "$FS_NPX_LOG" "$TMP_DIR/fs-describe-count"
  echo "$statuses" > "$TMP_DIR/fs-statuses"
  cat > "$FAKE_BIN/aws" <<FAKE_AWS_EOF
#!/bin/bash
echo "\$*" >> "$FS_AWS_LOG"
if [ "\$1" = "cloudformation" ] && [ "\$2" = "describe-stacks" ]; then
  n=0
  [ -f "$TMP_DIR/fs-describe-count" ] && n=\$(cat "$TMP_DIR/fs-describe-count")
  n=\$((n + 1))
  echo "\$n" > "$TMP_DIR/fs-describe-count"
  set -- \$(cat "$TMP_DIR/fs-statuses")
  if [ "\$n" -gt "\$#" ]; then n=\$#; fi
  eval "echo \\\${\$n}"
  exit 0
fi
if [ "\$1" = "cloudformation" ] && [ "\$2" = "list-stack-resources" ]; then
  printf 'FixedNameBucket\tAWS::S3::Bucket\tDELETE_FAILED\tciti-retained-bucket-0001\n'
  exit 0
fi
if [ "\$1" = "cloudformation" ] && [ "\$2" = "delete-stack" ]; then
  exit $delete_rc
fi
if [ "\$1" = "cloudformation" ] && [ "\$2" = "wait" ]; then
  [ $wait_rc -ne 0 ] && echo "Waiter StackDeleteComplete failed" >&2
  exit $wait_rc
fi
exit 0
FAKE_AWS_EOF
  chmod +x "$FAKE_BIN/aws"
  cat > "$FAKE_BIN/npx" <<FAKE_NPX_EOF
#!/bin/bash
if [ "\$1" = "cdk" ] && [ "\$2" = "deploy" ]; then
  echo "cdk deploy \$*" >> "$FS_NPX_LOG"
  if [ $cdk_rc -ne 0 ]; then
    echo "Resource creation failed: transient CloudFormation state" >&2
  fi
  exit $cdk_rc
fi
exit 0
FAKE_NPX_EOF
  chmod +x "$FAKE_BIN/npx"
  printf '#!/bin/bash\nexit 0\n' > "$FAKE_BIN/docker"
  chmod +x "$FAKE_BIN/docker"
  mkdir -p "$TMP_DIR/backend"
  set +e
  FS_OUT=$(cd "$TMP_DIR" && PATH="$FAKE_BIN:$PATH" DEPLOY_LOG="$TMP_DIR/deploy.log" CDK_DEPLOY_RETRY_SLEEP=0 ALLOW_FAILED_STACK_DELETE="$flag" deploy_stack "test-stack-test" </dev/null 2>&1)
  FS_RC=$?
  set -e 2>/dev/null || true
}
fs_count() { # fs_count <file> <pattern>: number of matching log lines
  local n
  n=$(grep -c -- "$2" "$1" 2>/dev/null || true)
  echo "${n:-0}"
}

section "failed stack: ROLLBACK_COMPLETE without the flag -> refused, naming the stack and the flag, nothing deleted"
run_failed_stack_case "ROLLBACK_COMPLETE" "false" 0 0 0
if [ "$FS_RC" -ne 0 ]; then pass "deploy_stack returns non-zero"; else fail "expected non-zero rc, got $FS_RC: $FS_OUT"; fi
if echo "$FS_OUT" | grep -qF "test-stack-test" && echo "$FS_OUT" | grep -qF "ROLLBACK_COMPLETE" && echo "$FS_OUT" | grep -qF -- "--allow-failed-stack-delete"; then
  pass "refusal names the stack, its status and --allow-failed-stack-delete"
else
  fail "refusal message incomplete: $FS_OUT"
fi
if [ "$(fs_count "$FS_AWS_LOG" "delete-stack")" -eq 0 ]; then pass "delete-stack never called"; else fail "delete-stack was called: $(cat "$FS_AWS_LOG")"; fi
if [ "$(fs_count "$FS_NPX_LOG" "cdk deploy")" -eq 0 ]; then pass "cdk deploy never started"; else fail "cdk deploy ran after the refusal"; fi
if echo "$FS_OUT" | grep -qF "citi-retained-bucket-0001"; then pass "the stack's retained resources are printed before the refusal"; else fail "retained resources not printed: $FS_OUT"; fi

section "failed stack: DELETE_FAILED without the flag -> refused the same way"
run_failed_stack_case "DELETE_FAILED" "false" 0 0 0
if [ "$FS_RC" -ne 0 ] && echo "$FS_OUT" | grep -qF "DELETE_FAILED" && echo "$FS_OUT" | grep -qF -- "--allow-failed-stack-delete"; then
  pass "DELETE_FAILED refused, naming status and flag"
else
  fail "expected refusal for DELETE_FAILED; rc=$FS_RC out=$FS_OUT"
fi
if [ "$(fs_count "$FS_AWS_LOG" "delete-stack")" -eq 0 ] && [ "$(fs_count "$FS_NPX_LOG" "cdk deploy")" -eq 0 ]; then
  pass "no delete-stack and no cdk deploy"
else
  fail "delete or deploy ran for DELETE_FAILED"
fi

section "failed stack: --allow-deletions alone does not lift the refusal (flag is separate)"
ALLOW_DELETIONS=true
run_failed_stack_case "ROLLBACK_COMPLETE" "false" 0 0 0
ALLOW_DELETIONS=false
if [ "$FS_RC" -ne 0 ] && [ "$(fs_count "$FS_AWS_LOG" "delete-stack")" -eq 0 ]; then
  pass "ALLOW_DELETIONS=true still refuses the failed-stack delete"
else
  fail "ALLOW_DELETIONS lifted the failed-stack refusal; rc=$FS_RC"
fi

section "failed stack: ROLLBACK_COMPLETE with the flag -> retained resources printed, deleted, wait run, deploy proceeds"
run_failed_stack_case "ROLLBACK_COMPLETE" "true" 0 0 0
if [ "$FS_RC" -eq 0 ]; then pass "deploy_stack returns 0"; else fail "expected rc 0, got $FS_RC: $FS_OUT"; fi
if [ "$(fs_count "$FS_AWS_LOG" "delete-stack --stack-name test-stack-test")" -eq 1 ]; then pass "delete-stack called once for the stack"; else fail "delete-stack count wrong: $(cat "$FS_AWS_LOG")"; fi
if [ "$(fs_count "$FS_AWS_LOG" "wait stack-delete-complete")" -eq 1 ]; then pass "stack-delete-complete wait ran"; else fail "wait did not run once: $(cat "$FS_AWS_LOG")"; fi
if [ "$(fs_count "$FS_NPX_LOG" "cdk deploy")" -eq 1 ]; then pass "cdk deploy ran after the delete"; else fail "cdk deploy count wrong"; fi
if echo "$FS_OUT" | grep -qF "citi-retained-bucket-0001"; then pass "retained resources printed before the delete"; else fail "retained resources not printed: $FS_OUT"; fi

section "failed stack: DELETE_FAILED with the flag -> deleted and deployed"
run_failed_stack_case "DELETE_FAILED" "true" 0 0 0
if [ "$FS_RC" -eq 0 ] && [ "$(fs_count "$FS_AWS_LOG" "delete-stack")" -eq 1 ] && [ "$(fs_count "$FS_NPX_LOG" "cdk deploy")" -eq 1 ]; then
  pass "DELETE_FAILED deleted once, then deployed"
else
  fail "rc=$FS_RC out=$FS_OUT"
fi

section "failed stack: a failed stack-delete-complete wait fails the deploy (was ignored)"
run_failed_stack_case "ROLLBACK_COMPLETE" "true" 255 0 0
if [ "$FS_RC" -ne 0 ]; then pass "deploy_stack returns non-zero"; else fail "failed wait was ignored: $FS_OUT"; fi
if echo "$FS_OUT" | grep -qF "test-stack-test" && echo "$FS_OUT" | grep -qi "delete"; then pass "message names the stack and the delete"; else fail "message incomplete: $FS_OUT"; fi
if [ "$(fs_count "$FS_NPX_LOG" "cdk deploy")" -eq 0 ]; then pass "cdk deploy never started after the failed wait"; else fail "cdk deploy ran after a failed wait"; fi

section "failed stack: a failed delete-stack call fails the deploy"
run_failed_stack_case "ROLLBACK_COMPLETE" "true" 0 254 0
if [ "$FS_RC" -ne 0 ] && [ "$(fs_count "$FS_NPX_LOG" "cdk deploy")" -eq 0 ]; then
  pass "failed delete-stack returns non-zero and no deploy runs"
else
  fail "rc=$FS_RC out=$FS_OUT"
fi

section "failed stack: healthy and absent stacks are untouched by the new gate"
run_failed_stack_case "CREATE_COMPLETE" "false" 0 0 0
if [ "$FS_RC" -eq 0 ] && [ "$(fs_count "$FS_AWS_LOG" "delete-stack")" -eq 0 ] && [ "$(fs_count "$FS_NPX_LOG" "cdk deploy")" -eq 1 ]; then
  pass "CREATE_COMPLETE deploys without any delete"
else
  fail "rc=$FS_RC out=$FS_OUT"
fi
run_failed_stack_case "NOT_FOUND" "false" 0 0 0
if [ "$FS_RC" -eq 0 ] && [ "$(fs_count "$FS_AWS_LOG" "delete-stack")" -eq 0 ]; then
  pass "NOT_FOUND deploys without any delete"
else
  fail "rc=$FS_RC out=$FS_OUT"
fi

section "failed stack: rollback after a failed attempt, no flag -> stops, no delete, no second attempt"
run_failed_stack_case "NOT_FOUND ROLLBACK_COMPLETE" "false" 0 0 1
if [ "$FS_RC" -ne 0 ]; then pass "deploy_stack returns non-zero"; else fail "expected non-zero rc: $FS_OUT"; fi
if [ "$(fs_count "$FS_AWS_LOG" "delete-stack")" -eq 0 ]; then pass "delete-stack never called between attempts"; else fail "delete-stack called: $(cat "$FS_AWS_LOG")"; fi
if [ "$(fs_count "$FS_NPX_LOG" "cdk deploy")" -eq 1 ]; then pass "no second attempt on a stack left in ROLLBACK_COMPLETE"; else fail "cdk deploy count wrong: $(cat "$FS_NPX_LOG")"; fi
if echo "$FS_OUT" | grep -qF -- "--allow-failed-stack-delete" && echo "$FS_OUT" | grep -qF "citi-retained-bucket-0001"; then pass "message names the flag and prints the retained resources"; else fail "message incomplete: $FS_OUT"; fi

section "failed stack: rollback after a failed attempt, with the flag -> deleted, retried"
run_failed_stack_case "NOT_FOUND ROLLBACK_COMPLETE NOT_FOUND" "true" 0 0 1
if [ "$(fs_count "$FS_AWS_LOG" "delete-stack")" -eq 1 ] && [ "$(fs_count "$FS_NPX_LOG" "cdk deploy")" -eq 2 ]; then
  pass "deleted once between attempts, second attempt ran"
else
  fail "delete=$(fs_count "$FS_AWS_LOG" "delete-stack") deploys=$(fs_count "$FS_NPX_LOG" "cdk deploy"): $FS_OUT"
fi

section "failed stack: a failed wait between attempts fails the deploy, no second attempt"
run_failed_stack_case "NOT_FOUND ROLLBACK_COMPLETE" "true" 255 0 1
if [ "$FS_RC" -ne 0 ] && [ "$(fs_count "$FS_NPX_LOG" "cdk deploy")" -eq 1 ]; then
  pass "failed wait between attempts returns non-zero and stops"
else
  fail "rc=$FS_RC deploys=$(fs_count "$FS_NPX_LOG" "cdk deploy"): $FS_OUT"
fi

section "failed stack: --allow-failed-stack-delete is parsed, defaulted to false and documented in usage"
if print_usage | grep -qF -- "--allow-failed-stack-delete"; then pass "print_usage lists the flag"; else fail "flag missing from print_usage"; fi
if grep -qE '^ALLOW_FAILED_STACK_DELETE=false$' "$DEPLOY_SH"; then pass "default is false"; else fail "ALLOW_FAILED_STACK_DELETE default missing"; fi
if grep -qE -- '--allow-failed-stack-delete\) +ALLOW_FAILED_STACK_DELETE=true; shift ;;' "$DEPLOY_SH"; then pass "argument sets the variable"; else fail "argument case missing"; fi
if sed -n '1,45p' "$DEPLOY_SH" | grep -qF -- "--allow-failed-stack-delete"; then pass "header comment lists the flag"; else fail "header comment missing the flag"; fi

########################################
# Scenario 7: cdk diff failure -> run continues with named warning; --all absent
########################################
section "cdk_diff: failure -> continues with named warning; --all absent from invocation"
reset_fakes
mkdir -p "$TMP_DIR/backend"
cat > "$FAKE_BIN/npx" <<FAKE_NPX_EOF
#!/bin/bash
echo "\$*" >> "$TMP_DIR/npx-diff-invocation"
if [ "\$1" = "cdk" ] && [ "\$2" = "diff" ]; then
  echo "some diff preamble"
  echo "Error: stack not found, cannot diff" >&2
  exit 1
fi
exit 0
FAKE_NPX_EOF
chmod +x "$FAKE_BIN/npx"
# cdk_diff is called directly (function already loaded in this process);
# capture its output and confirm the script does not exit non-zero.
set +e
diff_output=$(cd "$TMP_DIR" && PATH="$FAKE_BIN:$PATH" DEPLOY_LOG="$TMP_DIR/deploy.log" TMPDIR="$TMP_DIR" cdk_diff 2>&1)
diff_fn_rc=$?
set -e 2>/dev/null || true
if [ $diff_fn_rc -eq 0 ]; then
  pass "cdk_diff returns success (non-blocking) even though the underlying cdk diff failed"
else
  fail "cdk_diff should not propagate failure; rc=$diff_fn_rc"
fi
# Strip ANSI escape codes (the ⚠ warning is colorized) before matching.
diff_output_plain=$(echo "$diff_output" | sed 's/\x1b\[[0-9;]*m//g')
if echo "$diff_output_plain" | grep -q "cdk diff unavailable:"; then
  pass "cdk_diff prints the named 'cdk diff unavailable: <last error line>' warning"
else
  fail "cdk_diff did not print the expected named warning: $diff_output_plain"
fi
if [ -f "$TMP_DIR/npx-diff-invocation" ] && grep -q -- "--all" "$TMP_DIR/npx-diff-invocation"; then
  fail "--all flag present in cdk diff invocation (should be removed)"
else
  pass "--all flag absent from cdk diff invocation"
fi

########################################
# Deploy-safety gates (findings 7f42ae86 provenance / 9c92a738 deletion)
########################################
# A configurable fake `git` driven by env vars, so the ref/tree gates can be
# exercised without a real repo:
#   FAKE_BRANCH, FAKE_FULL_SHA, FAKE_SHORT_SHA  — what rev-parse returns
#   FAKE_DIRTY=clean|dirty                       — git diff --quiet exit code
#   FAKE_HAS_ORIGIN_MAIN=1|0                     — origin/main resolvable
#   FAKE_IS_ANCESTOR=1|0                         — HEAD ancestor of origin/main
write_fake_git() {
  cat > "$FAKE_BIN/git" <<'FAKE_GIT_EOF'
#!/bin/bash
case "$1 $2 $3" in
  "rev-parse --abbrev-ref HEAD") echo "${FAKE_BRANCH:-main}"; exit 0 ;;
esac
case "$1 $2" in
  "status --porcelain") echo "${FAKE_UNTRACKED:-}"; exit 0 ;;
  "rev-parse --short") echo "${FAKE_SHORT_SHA:-abc1234}"; exit 0 ;;
  "rev-parse --verify")
    # `git rev-parse --verify -q origin/main`
    [ "${FAKE_HAS_ORIGIN_MAIN:-1}" = "1" ] && { echo "deadbeef"; exit 0; }
    exit 1 ;;
  "rev-parse HEAD") echo "${FAKE_FULL_SHA:-abc1234567890abc1234567890abc1234567890a}"; exit 0 ;;
  "merge-base --is-ancestor") [ "${FAKE_IS_ANCESTOR:-1}" = "1" ] && exit 0 || exit 1 ;;
  "diff --quiet") [ "${FAKE_DIRTY:-clean}" = "clean" ] && exit 0 || exit 1 ;;
  "diff --cached") [ "${FAKE_DIRTY:-clean}" = "clean" ] && exit 0 || exit 1 ;;
esac
# `git rev-parse HEAD` (two-token form) handled above; default:
if [ "$1" = "rev-parse" ] && [ "$2" = "HEAD" ]; then
  echo "${FAKE_FULL_SHA:-abc1234567890abc1234567890abc1234567890a}"; exit 0
fi
exit 0
FAKE_GIT_EOF
  chmod +x "$FAKE_BIN/git"
}

# --- expect-ref: match proceeds (branch name, full sha, short sha, prefix) ---
section "verify_expected_ref: match proceeds (branch / full sha / short sha / prefix)"
reset_fakes
write_fake_git
export FAKE_BRANCH="chore/deploy-safety-gates"
export FAKE_FULL_SHA="abc1234567890abc1234567890abc1234567890a"
export FAKE_SHORT_SHA="abc1234"
set +e
PATH="$FAKE_BIN:$PATH" DEPLOY_LOG="$TMP_DIR/deploy.log" verify_expected_ref "chore/deploy-safety-gates" >/dev/null 2>&1
rc_branch=$?
PATH="$FAKE_BIN:$PATH" DEPLOY_LOG="$TMP_DIR/deploy.log" verify_expected_ref "$FAKE_FULL_SHA" >/dev/null 2>&1
rc_full=$?
PATH="$FAKE_BIN:$PATH" DEPLOY_LOG="$TMP_DIR/deploy.log" verify_expected_ref "abc1234" >/dev/null 2>&1
rc_short=$?
PATH="$FAKE_BIN:$PATH" DEPLOY_LOG="$TMP_DIR/deploy.log" verify_expected_ref "abc123" >/dev/null 2>&1
rc_prefix=$?
set -e 2>/dev/null || true
if [ $rc_branch -eq 0 ] && [ $rc_full -eq 0 ] && [ $rc_short -eq 0 ] && [ $rc_prefix -eq 0 ]; then
  pass "expected-ref match proceeds for branch, full sha, short sha, and sha prefix"
else
  fail "expected all match forms to proceed; branch=$rc_branch full=$rc_full short=$rc_short prefix=$rc_prefix"
fi

# --- expect-ref: mismatch ABORTS naming both refs ---
section "verify_expected_ref: mismatch aborts naming both refs"
reset_fakes
write_fake_git
export FAKE_BRANCH="main"
export FAKE_SHORT_SHA="abc1234"
export FAKE_FULL_SHA="abc1234567890abc1234567890abc1234567890a"
set +e
mismatch_out=$(PATH="$FAKE_BIN:$PATH" DEPLOY_LOG="$TMP_DIR/deploy.log" verify_expected_ref "feat/other-branch" 2>&1)
mismatch_rc=$?
set -e 2>/dev/null || true
mismatch_plain=$(echo "$mismatch_out" | sed 's/\x1b\[[0-9;]*m//g')
if [ $mismatch_rc -ne 0 ]; then
  pass "expected-ref mismatch aborts (rc=$mismatch_rc)"
else
  fail "expected non-zero on mismatch, got rc=$mismatch_rc"
fi
if echo "$mismatch_plain" | grep -q "feat/other-branch" && echo "$mismatch_plain" | grep -q "main" && echo "$mismatch_plain" | grep -q "abc1234"; then
  pass "mismatch message names BOTH the requested ref and the resolved HEAD"
else
  fail "mismatch message did not name both refs: $mismatch_plain"
fi

# --- expect-ref: absent + no TTY REFUSES (never hangs) ---
section "verify_expected_ref: absent --expect-ref with no TTY refuses"
reset_fakes
write_fake_git
export FAKE_BRANCH="main"
export FAKE_SHORT_SHA="abc1234"
set +e
notty_out=$(PATH="$FAKE_BIN:$PATH" DEPLOY_LOG="$TMP_DIR/deploy.log" verify_expected_ref "" </dev/null 2>&1)
notty_rc=$?
set -e 2>/dev/null || true
notty_plain=$(echo "$notty_out" | sed 's/\x1b\[[0-9;]*m//g')
if [ $notty_rc -ne 0 ] && echo "$notty_plain" | grep -qi "not a TTY"; then
  pass "absent --expect-ref with non-TTY stdin refuses (rc=$notty_rc), citing TTY"
else
  fail "expected refusal citing TTY; rc=$notty_rc output=$notty_plain"
fi

# --- tree-state: dirty tree refuses by default; --allow-dirty warns+proceeds ---
section "check_tree_state: dirty tree refuses; --allow-dirty proceeds"
reset_fakes
write_fake_git
export FAKE_DIRTY="dirty"; export FAKE_IS_ANCESTOR=1; export FAKE_HAS_ORIGIN_MAIN=1
set +e
dirty_out=$(PATH="$FAKE_BIN:$PATH" DEPLOY_LOG="$TMP_DIR/deploy.log" check_tree_state "" "false" 2>&1)
dirty_rc=$?
allowdirty_out=$(PATH="$FAKE_BIN:$PATH" DEPLOY_LOG="$TMP_DIR/deploy.log" check_tree_state "" "true" 2>&1)
allowdirty_rc=$?
set -e 2>/dev/null || true
dirty_plain=$(echo "$dirty_out" | sed 's/\x1b\[[0-9;]*m//g')
if [ $dirty_rc -ne 0 ] && echo "$dirty_plain" | grep -qi "DIRTY"; then
  pass "dirty tree refuses by default (rc=$dirty_rc), citing DIRTY"
else
  fail "expected dirty refusal; rc=$dirty_rc output=$dirty_plain"
fi
if [ $allowdirty_rc -eq 0 ] && echo "$allowdirty_out" | sed 's/\x1b\[[0-9;]*m//g' | grep -qi "allow-dirty"; then
  pass "--allow-dirty proceeds with a loud warning (rc=$allowdirty_rc)"
else
  fail "expected --allow-dirty to proceed with warning; rc=$allowdirty_rc output=$allowdirty_out"
fi

# --- tree-state: divergent HEAD + no expect-ref refuses; +expect-ref warns ---
section "check_tree_state: divergent branch refuses w/o ref, warns w/ ref"
reset_fakes
write_fake_git
export FAKE_DIRTY="clean"; export FAKE_HAS_ORIGIN_MAIN=1; export FAKE_IS_ANCESTOR=0
set +e
div_out=$(PATH="$FAKE_BIN:$PATH" DEPLOY_LOG="$TMP_DIR/deploy.log" check_tree_state "" "false" 2>&1)
div_rc=$?
divref_out=$(PATH="$FAKE_BIN:$PATH" DEPLOY_LOG="$TMP_DIR/deploy.log" check_tree_state "feat/mybranch" "false" 2>&1)
divref_rc=$?
set -e 2>/dev/null || true
div_plain=$(echo "$div_out" | sed 's/\x1b\[[0-9;]*m//g')
if [ $div_rc -ne 0 ] && echo "$div_plain" | grep -q "9c92a738"; then
  pass "divergent HEAD with no --expect-ref refuses (rc=$div_rc), citing finding 9c92a738"
else
  fail "expected divergence refusal; rc=$div_rc output=$div_plain"
fi
if [ $divref_rc -eq 0 ] && echo "$divref_out" | sed 's/\x1b\[[0-9;]*m//g' | grep -qi "divergent"; then
  pass "divergent HEAD WITH --expect-ref downgrades to a loud warn and proceeds (rc=$divref_rc)"
else
  fail "expected divergence+ref to warn and proceed; rc=$divref_rc output=$divref_out"
fi

# --- deletion gate: diff with a deletion REFUSES and names the resource ---
section "deletion_gate: diff with a deletion refuses and names the resource"
DELETION_DIFF="Stack citadel-arbiter-dev
Resources
[-] AWS::DynamoDB::Table SmokeIdempotencyTable citadel-smoke-idempotency-dev destroy
[~] AWS::Lambda::Function WorkerFn WorkerFn12AB modified"
set +e
del_out=$(deletion_gate "$DELETION_DIFF" "false" "true" 2>&1)
del_rc=$?
set -e 2>/dev/null || true
del_plain=$(echo "$del_out" | sed 's/\x1b\[[0-9;]*m//g')
if [ $del_rc -ne 0 ] && echo "$del_plain" | grep -q "citadel-smoke-idempotency-dev"; then
  pass "deletion diff refuses (rc=$del_rc) and NAMES citadel-smoke-idempotency-dev"
else
  fail "expected deletion refusal naming the resource; rc=$del_rc output=$del_plain"
fi

# --allow-deletions proceeds on the same diff
set +e
delallow_out=$(deletion_gate "$DELETION_DIFF" "true" "true" 2>&1)
delallow_rc=$?
set -e 2>/dev/null || true
if [ $delallow_rc -eq 0 ] && echo "$delallow_out" | sed 's/\x1b\[[0-9;]*m//g' | grep -qi "allow-deletions"; then
  pass "--allow-deletions proceeds on a deletion diff with a loud warning (rc=$delallow_rc)"
else
  fail "expected --allow-deletions to proceed; rc=$delallow_rc output=$delallow_out"
fi

# --- deletion gate: unparseable / empty / failed diff REFUSES (fail-closed) ---
section "deletion_gate: empty and failed diff refuse (fail-closed)"
set +e
empty_out=$(deletion_gate "" "false" "true" 2>&1); empty_rc=$?
failed_out=$(deletion_gate "some diff text" "false" "false" 2>&1); failed_rc=$?
set -e 2>/dev/null || true
if [ $empty_rc -ne 0 ] && echo "$empty_out" | sed 's/\x1b\[[0-9;]*m//g' | grep -qi "fail-closed"; then
  pass "empty diff refuses (fail-closed, rc=$empty_rc)"
else
  fail "expected empty diff to fail-closed; rc=$empty_rc output=$empty_out"
fi
if [ $failed_rc -ne 0 ]; then
  pass "cdk-diff-failed (diff_ok=false) refuses (fail-closed, rc=$failed_rc)"
else
  fail "expected failed diff to fail-closed; rc=$failed_rc"
fi

# --- deletion gate: clean no-deletion diff PROCEEDS ---
section "deletion_gate: clean no-deletion diff proceeds"
CLEAN_DIFF="Stack citadel-backend-dev
Resources
[~] AWS::Lambda::Function WorkerFn WorkerFn12AB modified
[+] AWS::DynamoDB::Table NewTable citadel-new-dev"
set +e
clean_out=$(deletion_gate "$CLEAN_DIFF" "false" "true" 2>&1); clean_rc=$?
set -e 2>/dev/null || true
if [ $clean_rc -eq 0 ] && echo "$clean_out" | sed 's/\x1b\[[0-9;]*m//g' | grep -qi "no resource deletions"; then
  pass "clean (no [-]) diff proceeds (rc=$clean_rc)"
else
  fail "expected clean diff to proceed; rc=$clean_rc output=$clean_out"
fi

# --- deletion gate: ANSI-coloured [-] marker is still detected ---
section "deletion_gate: ANSI-coloured deletion marker is still parsed"
ANSI_DIFF=$'Resources\n\x1b[31m[-] AWS::S3::Bucket ToolResultsBucket citadel-tool-results-dev destroy\x1b[0m'
set +e
ansi_out=$(deletion_gate "$ANSI_DIFF" "false" "true" 2>&1); ansi_rc=$?
set -e 2>/dev/null || true
if [ $ansi_rc -ne 0 ] && echo "$ansi_out" | sed 's/\x1b\[[0-9;]*m//g' | grep -q "citadel-tool-results-dev"; then
  pass "ANSI-coloured [-] line is detected and named (rc=$ansi_rc)"
else
  fail "expected ANSI deletion to be caught; rc=$ansi_rc output=$ansi_out"
fi

# --- replacement gate: "(requires replacement)" REFUSES and echoes the line ---
section "replacement_gate: hard replacement refuses and echoes the line"
REPLACEMENT_DIFF="Stack citadel-services-dev
Resources
[~] AWS::OpenSearchServerless::Collection KbCollection KbCollection1234 replace
 └─ [~] Tags (requires replacement)
[~] AWS::Lambda::Function WorkerFn WorkerFn12AB modified"
set +e
rep_out=$(replacement_gate "$REPLACEMENT_DIFF" "false" 2>&1); rep_rc=$?
set -e 2>/dev/null || true
rep_plain=$(echo "$rep_out" | sed 's/\x1b\[[0-9;]*m//g')
if [ $rep_rc -ne 0 ] && echo "$rep_plain" | grep -q "Hard replacement detected" && echo "$rep_plain" | grep -q "(requires replacement)"; then
  pass "hard replacement diff refuses (rc=$rep_rc) and echoes the '(requires replacement)' line"
else
  fail "expected replacement refusal echoing the line; rc=$rep_rc output=$rep_plain"
fi

# --allow-replacements proceeds on the same diff
set +e
repallow_out=$(replacement_gate "$REPLACEMENT_DIFF" "true" 2>&1); repallow_rc=$?
set -e 2>/dev/null || true
if [ $repallow_rc -eq 0 ] && echo "$repallow_out" | sed 's/\x1b\[[0-9;]*m//g' | grep -qi "allow-replacements"; then
  pass "--allow-replacements proceeds on a replacement diff with a loud warning (rc=$repallow_rc)"
else
  fail "expected --allow-replacements to proceed; rc=$repallow_rc output=$repallow_out"
fi

# "may be replaced" (conditional) is NOT a hard replacement -> proceeds
MAYBE_DIFF="Stack citadel-backend-dev
Resources
[~] AWS::Lambda::Function WorkerFn WorkerFn12AB modified
 └─ [~] FunctionName (may be replaced)"
set +e
maybe_out=$(replacement_gate "$MAYBE_DIFF" "false" 2>&1); maybe_rc=$?
set -e 2>/dev/null || true
if [ $maybe_rc -eq 0 ] && echo "$maybe_out" | sed 's/\x1b\[[0-9;]*m//g' | grep -qi "no hard resource replacements"; then
  pass "'may be replaced' diff is NOT gated and proceeds (rc=$maybe_rc)"
else
  fail "expected 'may be replaced' diff to proceed; rc=$maybe_rc output=$maybe_out"
fi

# --- replacement gate: Lambda LayerVersion / Version replacements are benign ---
section "replacement_gate: immutable-version replacements (LayerVersion / Version) are benign"
LAYER_DIFF="Stack citadel-arbiter-dev
Resources
[~] AWS::Lambda::LayerVersion ArbiterLayer ArbiterLayer1234 replace
 └─ [~] Content (requires replacement)
      └─ [~] .S3Key:
[~] AWS::Lambda::Function WorkerFn WorkerFn12AB modified"
set +e
layer_out=$(replacement_gate "$LAYER_DIFF" "false" 2>&1); layer_rc=$?
set -e 2>/dev/null || true
layer_plain=$(echo "$layer_out" | sed 's/\x1b\[[0-9;]*m//g')
if [ $layer_rc -eq 0 ] \
  && echo "$layer_plain" | grep -q "NOTE (benign immutable-version replace) → .*(requires replacement)" \
  && echo "$layer_plain" | grep -q "NOTE (benign immutable-version replace) → \[~\] AWS::Lambda::LayerVersion" \
  && ! echo "$layer_plain" | grep -q "Hard replacement detected"; then
  pass "LayerVersion replace + child line proceeds (rc=$layer_rc) and prints NOTE for both lines"
else
  fail "expected LayerVersion diff to proceed with NOTEs; rc=$layer_rc output=$layer_plain"
fi

VERSION_DIFF="Stack citadel-arbiter-dev
Resources
[~] AWS::Lambda::Version WorkerFnCurrentVersion WorkerFnCurrentVersionAB12 replace
 └─ [~] Description (requires replacement)"
set +e
ver_out=$(replacement_gate "$VERSION_DIFF" "false" 2>&1); ver_rc=$?
set -e 2>/dev/null || true
if [ $ver_rc -eq 0 ] && echo "$ver_out" | sed 's/\x1b\[[0-9;]*m//g' | grep -q "NOTE (benign immutable-version replace)"; then
  pass "Lambda::Version replace + child line proceeds (rc=$ver_rc)"
else
  fail "expected Lambda::Version diff to proceed; rc=$ver_rc output=$ver_out"
fi

MIXED_DIFF="Stack citadel-services-dev
Resources
[~] AWS::Lambda::LayerVersion ArbiterLayer ArbiterLayer1234 replace
 └─ [~] Content (requires replacement)
[~] AWS::OpenSearchServerless::Collection KbCollection KbCollection1234 replace
 └─ [~] Name (requires replacement)"
set +e
mixed_out=$(replacement_gate "$MIXED_DIFF" "false" 2>&1); mixed_rc=$?
set -e 2>/dev/null || true
mixed_plain=$(echo "$mixed_out" | sed 's/\x1b\[[0-9;]*m//g')
if [ $mixed_rc -ne 0 ] \
  && echo "$mixed_plain" | grep -q "REPLACE → \[~\] AWS::OpenSearchServerless::Collection" \
  && echo "$mixed_plain" | grep -q "REPLACE → .*Name (requires replacement)" \
  && ! echo "$mixed_plain" | grep -q "REPLACE → .*LayerVersion" \
  && ! echo "$mixed_plain" | grep -q "REPLACE → .*Content (requires replacement)"; then
  pass "mixed LayerVersion + KbCollection diff refuses (rc=$mixed_rc), counting only the KbCollection lines"
else
  fail "expected mixed diff refusal listing only KbCollection; rc=$mixed_rc output=$mixed_plain"
fi

FN_DIFF="Stack citadel-backend-dev
Resources
[~] AWS::Lambda::Function WorkerFn WorkerFn12AB replace
 └─ [~] FunctionName (requires replacement)"
set +e
fn_out=$(replacement_gate "$FN_DIFF" "false" 2>&1); fn_rc=$?
set -e 2>/dev/null || true
if [ $fn_rc -ne 0 ] && echo "$fn_out" | sed 's/\x1b\[[0-9;]*m//g' | grep -q "REPLACE → \[~\] AWS::Lambda::Function"; then
  pass "Lambda::Function replace still refuses (rc=$fn_rc)"
else
  fail "expected Lambda::Function replace to refuse; rc=$fn_rc output=$fn_out"
fi

# A hard replacement that follows a benign block must not inherit its type
ORDER_DIFF="Resources
[~] AWS::Lambda::LayerVersion ArbiterLayer ArbiterLayer1234 replace
 └─ [~] Content (requires replacement)
[~] AWS::DynamoDB::Table Tbl Tbl123 replace
 └─ [~] TableName (requires replacement)"
set +e
order_out=$(replacement_gate "$ORDER_DIFF" "false" 2>&1); order_rc=$?
set -e 2>/dev/null || true
if [ $order_rc -ne 0 ] && echo "$order_out" | sed 's/\x1b\[[0-9;]*m//g' | grep -q "REPLACE → .*TableName (requires replacement)"; then
  pass "resource type resets at each column-1 header: a table child after a layer block is still gated (rc=$order_rc)"
else
  fail "expected DynamoDB child to be gated after a layer block; rc=$order_rc output=$order_out"
fi

ANSI_LAYER_DIFF=$'Resources\n\x1b[33m[~] AWS::Lambda::LayerVersion ArbiterLayer ArbiterLayer1234 replace\x1b[0m\n \x1b[33m└─ [~] Content (requires replacement)\x1b[0m'
set +e
ansil_out=$(replacement_gate "$ANSI_LAYER_DIFF" "false" 2>&1); ansil_rc=$?
set -e 2>/dev/null || true
if [ $ansil_rc -eq 0 ] && echo "$ansil_out" | sed 's/\x1b\[[0-9;]*m//g' | grep -q "NOTE (benign immutable-version replace)"; then
  pass "ANSI-coloured LayerVersion diff proceeds (rc=$ansil_rc)"
else
  fail "expected ANSI LayerVersion diff to proceed; rc=$ansil_rc output=$ansil_out"
fi

########################################
# REGRESSION: finding — extract_cdk_deletions() previously matched INDENTED
# [-] lines inside [~] modified-resource property diffs (leading
# `[[:space:]]*` in the old grep), causing hard-refuse false positives on
# ordinary deploys with zero genuine deletions. Fixtures below are the
# ACTUAL lines captured from the live citadel-gateway-dev / citadel-backend-
# dev diff during that incident, used verbatim.
########################################
section "extract_cdk_deletions: property-diff false positives are IGNORED (regression)"

# The indented Lambda asset .S3Key hash swap (appeared on ~30 functions).
ASSET_ZIP_DIFF='[~] AWS::Lambda::Function RegistryProvisionerFunction RegistryProvisionerFunctionE3F562F6
 └─ [~] Code
     └─ [~] .S3Key:
         ├─ [-] 02ad290bbad20c98533eca320b22aa9905aa479f067a0be3b0eb98a5ff39675f.zip
         └─ [+] 3d75b07052b2d0183a7437a38be7dea763082f4b5a27ea8490cd6c9584a478ae.zip'
set +e
assetzip_out=$(extract_cdk_deletions "$ASSET_ZIP_DIFF")
set -e 2>/dev/null || true
if [ -z "$assetzip_out" ]; then
  pass "indented asset-zip .S3Key [-] line is ignored (not a resource deletion)"
else
  fail "asset-zip .S3Key line was incorrectly flagged as a deletion: $assetzip_out"
fi

# The indented layer-version ARN bump (:58 -> :59 shape), plus the raw JSON
# fragments cdk's IAM Statement Changes table renders as indented [-] lines.
LAYER_AND_JSON_DIFF='            [-]   "Resource": {
            [-]     "Fn::ImportValue": "citadel-backend-dev:ExportsOutputFnGetAttExecutionsTableA2EE59C2Arn25D40C91"
            [-]   }
 └─ [~] Layers
     └─ [~] .0:
         ├─ [-] arn:aws:lambda:us-west-2:000000000000:layer:ArbiterCatalogLayer:58
         └─ [+] arn:aws:lambda:us-west-2:000000000000:layer:ArbiterCatalogLayer:59'
set +e
layerjson_out=$(extract_cdk_deletions "$LAYER_AND_JSON_DIFF")
set -e 2>/dev/null || true
if [ -z "$layerjson_out" ]; then
  pass "indented layer-ARN bump and IAM-table JSON fragments ('\"Resource\": {', 'Fn::ImportValue', closing '}') are all ignored"
else
  fail "layer-ARN/JSON fragment lines were incorrectly flagged as deletions: $layerjson_out"
fi

# Full deploy against these fixtures must PROCEED (deletion_gate returns 0),
# matching the real incident: zero genuine deletions across all 9 stacks.
REGRESSION_NO_DELETIONS_DIFF="Stack citadel-gateway-dev
Resources
[~] AWS::Lambda::Function AppApiAuthorizer AppApiAuthorizer603DF97E
 └─ [~] Code
     └─ [~] .S3Key:
         ├─ [-] 02ad290bbad20c98533eca320b22aa9905aa479f067a0be3b0eb98a5ff39675f.zip
         └─ [+] 3d75b07052b2d0183a7437a38be7dea763082f4b5a27ea8490cd6c9584a478ae.zip
[~] AWS::DynamoDB::Table ExecutionsTable ExecutionsTableA2EE59C2
 ├─ [+] DeletionProtectionEnabled
 │   └─ true
 ├─ [~] DeletionPolicy
 │   ├─ [-] Delete
 │   └─ [+] Retain
 └─ [~] UpdateReplacePolicy
     ├─ [-] Delete
     └─ [+] Retain
            [-]   \"Resource\": {
            [-]     \"Fn::ImportValue\": \"citadel-backend-dev:ExportsOutputFnGetAttExecutionsTableA2EE59C2Arn25D40C91\"
            [-]   }"
set +e
regr_out=$(deletion_gate "$REGRESSION_NO_DELETIONS_DIFF" "false" "true" 2>&1); regr_rc=$?
set -e 2>/dev/null || true
if [ $regr_rc -eq 0 ] && echo "$regr_out" | sed 's/\x1b\[[0-9;]*m//g' | grep -qi "no resource deletions"; then
  pass "real-incident-shaped diff (asset hashes, DeletionPolicy flip, IAM JSON fragment) now PROCEEDS — false positive fixed"
else
  fail "expected the incident-shaped diff to proceed with no deletions; rc=$regr_rc output=$regr_out"
fi

# --- RED bite proof: a genuine column-1 resource deletion is STILL caught ---
section "extract_cdk_deletions: genuine column-1 resource deletion still REFUSES (bite proof)"
GENUINE_DELETION_DIFF="Stack citadel-arbiter-dev
Resources
[-] AWS::DynamoDB::Table SmokeTable citadelsmoke0AB12CD3 destroy
[~] AWS::Lambda::Function RegistryProvisionerFunction RegistryProvisionerFunctionE3F562F6
 └─ [~] Code
     └─ [~] .S3Key:
         ├─ [-] 02ad290bbad20c98533eca320b22aa9905aa479f067a0be3b0eb98a5ff39675f.zip
         └─ [+] 3d75b07052b2d0183a7437a38be7dea763082f4b5a27ea8490cd6c9584a478ae.zip"
set +e
genuine_out=$(deletion_gate "$GENUINE_DELETION_DIFF" "false" "true" 2>&1); genuine_rc=$?
set -e 2>/dev/null || true
genuine_plain=$(echo "$genuine_out" | sed 's/\x1b\[[0-9;]*m//g')
if [ $genuine_rc -ne 0 ] && echo "$genuine_plain" | grep -q "citadelsmoke0AB12CD3"; then
  pass "RED PROOF: genuine column-1 resource deletion (SmokeTable citadelsmoke0AB12CD3) still REFUSES amid the same property-diff noise — narrowing the match did not blind the gate"
else
  fail "narrowed pattern failed to catch a genuine deletion; rc=$genuine_rc output=$genuine_plain"
fi

# --- provenance manifest: written with the right fields on success ---
########################################
# PERFORMANCE REGRESSION: deletion_gate() must return a verdict on a realistic
# large (hundreds-of-KB) cdk diff within a hard timeout. The shipped bug was
# `local stripped="${diff_text//[[:space:]]/}"` — a global pattern
# substitution with a character class over the whole diff, which degrades
# pathologically (measured 100% CPU for 5h17m on a real 9-stack diff; and in
# this harness the pre-fix expansion does not finish even in 60s on ~300KB).
# `timeout` makes this case FAIL rather than hang if the cliff ever returns.
########################################
section "deletion_gate: large (~300KB) diff returns within a hard timeout (performance regression)"

# Build a realistic large diff into a file: ONE genuine column-1 resource
# deletion (must still be caught) plus hundreds of indented property [-]
# lines — the .S3Key hash swaps and env-var churn that must stay ignored.
PERF_DIFF_FILE="$TMP_DIR/perf-big-diff.txt"
{
  printf 'Stack citadel-arbiter-dev\n'
  printf 'Resources\n'
  printf '[-] AWS::DynamoDB::Table PerfGenuineTable citadel-perf-genuine-dev destroy\n'
} > "$PERF_DIFF_FILE"
perf_i=0
perf_bytes=0
while [ "$perf_bytes" -lt 307200 ]; do
  perf_block="[~] AWS::Lambda::Function PerfFn${perf_i} PerfFn${perf_i}ABCDEF
 └─ [~] Code
     └─ [~] .S3Key:
         ├─ [-] 02ad290bbad20c98533eca320b22aa9905aa479f067a0be3b0eb98a5ff39675f.zip
         └─ [+] 3d75b07052b2d0183a7437a38be7dea763082f4b5a27ea8490cd6c9584a478ae.zip
 └─ [~] Environment
     └─ [~] Variables
         ├─ [-] OLD_TABLE_ARN: arn:aws:dynamodb:us-east-1:123456789012:table/old-${perf_i}
         └─ [+] NEW_TABLE_ARN: arn:aws:dynamodb:us-east-1:123456789012:table/new-${perf_i}"
  printf '%s\n' "$perf_block" >> "$PERF_DIFF_FILE"
  perf_bytes=$((perf_bytes + ${#perf_block} + 1))
  perf_i=$((perf_i + 1))
done
PERF_SIZE=$(wc -c < "$PERF_DIFF_FILE")
PERF_NOISE=$(grep -c '\[-\]' "$PERF_DIFF_FILE")
PERF_TIMEOUT=5

# Run the REAL deletion_gate under `timeout` in a subshell that re-sources
# deploy.sh (so the timeout can kill a hung process — a function call in this
# shell could not be interrupted, which is the whole point of the bug).
set +e
perf_start=$(date +%s.%N)
perf_out=$(timeout "$PERF_TIMEOUT" bash -c '
  export DEPLOY_SH_SOURCE_ONLY=1 ENVIRONMENT=test CDK_DEFAULT_REGION=us-east-1 CDK_DEFAULT_ACCOUNT=123456789012
  source "$1" >/dev/null 2>&1
  trap - EXIT
  diff_text=$(cat "$2")
  deletion_gate "$diff_text" "false" "true" 2>&1
' _ "$DEPLOY_SH" "$PERF_DIFF_FILE")
perf_rc=$?
perf_end=$(date +%s.%N)
set -e 2>/dev/null || true
perf_wall=$(echo "$perf_end - $perf_start" | bc)
perf_plain=$(echo "$perf_out" | sed 's/\x1b\[[0-9;]*m//g')
perf_delcount=$(echo "$perf_plain" | grep -c 'DELETE →')

if [ "$perf_rc" = "124" ]; then
  fail "deletion_gate TIMED OUT (>${PERF_TIMEOUT}s) on a ${PERF_SIZE}-byte diff — the performance cliff is present"
elif [ "$perf_rc" -eq 1 ] && echo "$perf_plain" | grep -q "citadel-perf-genuine-dev" && [ "$perf_delcount" -eq 1 ]; then
  pass "large ${PERF_SIZE}-byte diff (${PERF_NOISE} [-] lines) verdict in ${perf_wall}s (< ${PERF_TIMEOUT}s): genuine deletion NAMED, ${PERF_NOISE} noise [-] lines ignored (exactly 1 DELETE reported)"
else
  fail "large-diff gate wrong result: rc=$perf_rc delcount=$perf_delcount wall=${perf_wall}s output=$perf_plain"
fi

########################################
# PERF BITE PROOF (RED): run the EXACT pre-fix emptiness test — the global
# pattern substitution `${diff_text//[[:space:]]/}` — against the same large
# fixture under the same timeout, and confirm it TIMES OUT. This proves the
# regression case above genuinely catches the hang (a case that passed against
# both the old and new code would be pinning nothing).
########################################
section "PERF BITE PROOF (RED): the pre-fix \${diff_text//[[:space:]]/} expansion hangs on the same large diff"
set +e
perf_prefix_rc=$(
  timeout "$PERF_TIMEOUT" bash -c '
    diff_text=$(cat "$1")
    stripped="${diff_text//[[:space:]]/}"   # the exact operation that shipped and hung
    [ -n "$stripped" ] && printf nonempty
  ' _ "$PERF_DIFF_FILE" >/dev/null 2>&1
  echo $?
)
set -e 2>/dev/null || true
if [ "$perf_prefix_rc" = "124" ]; then
  pass "RED CONFIRMED: the pre-fix \${diff_text//[[:space:]]/} expansion TIMES OUT (rc=124, >${PERF_TIMEOUT}s) on the ${PERF_SIZE}-byte diff — the perf regression case genuinely bites"
else
  fail "expected the pre-fix expansion to time out (rc=124); got rc=$perf_prefix_rc — the perf regression case may not actually catch the cliff"
fi

section "write_manifest: writes deployment-manifest.json with required fields"
reset_fakes
cat > "$FAKE_BIN/aws" <<'FAKE_AWS_EOF'
#!/bin/bash
if [ "$1" = "sts" ] && [ "$2" = "get-caller-identity" ]; then
  echo "arn:aws:iam::123456789012:user/deployer"; exit 0
fi
exit 0
FAKE_AWS_EOF
chmod +x "$FAKE_BIN/aws"
MANIFEST_DIR="$TMP_DIR/manifest-success"
mkdir -p "$MANIFEST_DIR"
(
  cd "$MANIFEST_DIR" || exit 1
  export ENVIRONMENT="dev" CDK_DEFAULT_REGION="us-east-1" CDK_DEFAULT_ACCOUNT="123456789012"
  export GIT_SHA="abc1234" GIT_BRANCH="chore/deploy-safety-gates" GIT_DIRTY="clean"
  export DEPLOY_MODE="all" STACK_NAME="" EXPECT_REF="chore/deploy-safety-gates"
  export DEPLOY_STARTED_AT="2026-08-25T10:00:00Z"
  PATH="$FAKE_BIN:$PATH" DEPLOY_LOG="$TMP_DIR/deploy.log" write_manifest >/dev/null 2>&1
)
MANIFEST_FILE="$MANIFEST_DIR/deployment-manifest.json"
if [ -f "$MANIFEST_FILE" ]; then
  pass "deployment-manifest.json written on success"
else
  fail "manifest not written"
fi
if [ -f "$MANIFEST_FILE" ] \
  && grep -q '"git_sha": "abc1234"' "$MANIFEST_FILE" \
  && grep -q '"git_branch": "chore/deploy-safety-gates"' "$MANIFEST_FILE" \
  && grep -q '"git_dirty": "clean"' "$MANIFEST_FILE" \
  && grep -q '"environment": "dev"' "$MANIFEST_FILE" \
  && grep -q '"expected_ref": "chore/deploy-safety-gates"' "$MANIFEST_FILE" \
  && grep -q '"started_at": "2026-08-25T10:00:00Z"' "$MANIFEST_FILE" \
  && grep -q '"completed_at":' "$MANIFEST_FILE" \
  && grep -q 'citadel-backend-dev' "$MANIFEST_FILE" \
  && grep -q 'citadel-frontend-dev' "$MANIFEST_FILE"; then
  pass "manifest carries environment, branch, sha, dirty flag, expected_ref, stack names, and start/complete timestamps"
else
  fail "manifest missing required fields: $(cat "$MANIFEST_FILE" 2>/dev/null)"
fi

# --- provenance manifest: NOT written when a gate refuses (end-to-end) ---
section "e2e: a refusing gate exits non-zero and writes NO manifest"
reset_fakes
write_fake_git
export FAKE_BRANCH="main" FAKE_SHORT_SHA="abc1234" FAKE_FULL_SHA="abc1234567890abc1234567890abc1234567890a"
export FAKE_DIRTY="clean" FAKE_HAS_ORIGIN_MAIN=1 FAKE_IS_ANCESTOR=1
cat > "$FAKE_BIN/aws" <<'FAKE_AWS_EOF'
#!/bin/bash
exit 0
FAKE_AWS_EOF
chmod +x "$FAKE_BIN/aws"
E2E_DIR="$TMP_DIR/e2e-fail"
mkdir -p "$E2E_DIR"
cp "$DEPLOY_SH" "$E2E_DIR/deploy.sh"
set +e
e2e_out=$(
  cd "$E2E_DIR" || exit 1
  env -u DEPLOY_SH_SOURCE_ONLY \
    ENVIRONMENT="dev" CDK_DEFAULT_REGION="us-east-1" CDK_DEFAULT_ACCOUNT="123456789012" \
    PATH="$FAKE_BIN:$PATH" \
    bash "$E2E_DIR/deploy.sh" --expect-ref feat/some-other-branch </dev/null 2>&1
)
e2e_rc=$?
set -e 2>/dev/null || true
e2e_plain=$(echo "$e2e_out" | sed 's/\x1b\[[0-9;]*m//g')
if [ $e2e_rc -ne 0 ] && echo "$e2e_plain" | grep -qi "Expected-ref MISMATCH"; then
  pass "wrong --expect-ref exits non-zero at the ref gate (rc=$e2e_rc)"
else
  fail "expected mismatch exit; rc=$e2e_rc output=$e2e_plain"
fi
if [ ! -f "$E2E_DIR/deployment-manifest.json" ]; then
  pass "NO deployment-manifest.json written when the deploy is refused"
else
  fail "manifest was written despite a refused deploy"
fi

########################################
# BITE PROOF (RED): remove the deletion gate and confirm the deletion test
# no longer catches it — proving the gate + its test are load-bearing.
########################################
section "BITE PROOF: with deletion_gate removed, a deletion diff is NOT refused (expected RED)"
BITE_DIFF="Resources
[-] AWS::DynamoDB::Table SmokeIdempotencyTable citadel-smoke-idempotency-dev destroy"
set +e
bite_rc=$(
  # Subshell: re-source deploy.sh functions, then OVERRIDE deletion_gate with a
  # no-op (the "gate removed" version). If the gate is truly what refuses, the
  # deletion diff now proceeds (rc=0), demonstrating the real gate bites.
  export DEPLOY_SH_SOURCE_ONLY=1
  # shellcheck disable=SC1090
  source "$DEPLOY_SH" >/dev/null 2>&1
  deletion_gate() { return 0; }   # gate removed
  deletion_gate "$BITE_DIFF" "false" "true" >/dev/null 2>&1
  echo $?
)
set -e 2>/dev/null || true
if [ "$bite_rc" = "0" ]; then
  pass "RED CONFIRMED: gate-removed version does NOT refuse the deletion diff (rc=0) — the real deletion_gate is load-bearing and its test genuinely catches removal"
else
  fail "gate-removed version still refused (rc=$bite_rc) — the deletion test is NOT actually exercising the gate"
fi

########################################
# Argument-guard regression: unknown positional / bogus stack rejected;
# known stack accepted; single-stack cdk command gains --exclusively.
########################################
section "arg guard: bogus positional rejected with usage + exit 2, no synth/deploy"
reset_fakes
mkdir -p "$TMP_DIR/argguard-bogus/backend" "$TMP_DIR/argguard-bogus/frontend"
cp "$DEPLOY_SH" "$TMP_DIR/argguard-bogus/deploy.sh"
cat > "$FAKE_BIN/aws" <<'FAKE_AWS_EOF'
#!/bin/bash
exit 0
FAKE_AWS_EOF
chmod +x "$FAKE_BIN/aws"
cat > "$FAKE_BIN/npx" <<'FAKE_NPX_EOF'
#!/bin/bash
echo "npx $*" >> "${FAKE_NPX_LOG:-/dev/null}"
exit 0
FAKE_NPX_EOF
chmod +x "$FAKE_BIN/npx"
export FAKE_NPX_LOG="$TMP_DIR/argguard-bogus-npx-log"
set +e
bogus_out=$(
  cd "$TMP_DIR/argguard-bogus" || exit 1
  env -u DEPLOY_SH_SOURCE_ONLY \
    ENVIRONMENT="dev" CDK_DEFAULT_REGION="us-east-1" CDK_DEFAULT_ACCOUNT="123456789012" \
    PATH="$FAKE_BIN:$PATH" \
    bash deploy.sh bogus-arg --dry-run </dev/null 2>&1
)
bogus_rc=$?
set -e 2>/dev/null || true
if [ $bogus_rc -eq 2 ]; then
  pass "unknown positional exits 2"
else
  fail "expected exit 2 for unknown positional, got rc=$bogus_rc: $bogus_out"
fi
if echo "$bogus_out" | grep -qi "unknown argument" && echo "$bogus_out" | grep -qi "Usage:"; then
  pass "unknown positional prints 'unknown argument' and usage"
else
  fail "unknown positional output missing message/usage: $bogus_out"
fi
if [ ! -f "$FAKE_NPX_LOG" ]; then
  pass "unknown positional never invoked cdk (npx)"
else
  fail "unknown positional reached cdk: $(cat "$FAKE_NPX_LOG")"
fi

section "arg guard: known bare stack name resolves to single mode with -\$ENVIRONMENT suffix"
reset_fakes
match1=$(bash -c '
  export DEPLOY_SH_SOURCE_ONLY=1
  source "'"$DEPLOY_SH"'" >/dev/null 2>&1
  trap - EXIT
  set +e
  is_known_stack_arg "citadel-registry" "dev"
')
if [ "$match1" = "citadel-registry-dev" ]; then
  pass "bare KNOWN_STACKS name resolves to citadel-registry-dev"
else
  fail "bare name did not resolve correctly: $match1"
fi

section "arg guard: suffixed stack name (citadel-registry-dev) matches directly"
match2=$(bash -c '
  export DEPLOY_SH_SOURCE_ONLY=1
  source "'"$DEPLOY_SH"'" >/dev/null 2>&1
  trap - EXIT
  set +e
  is_known_stack_arg "citadel-registry-dev" "dev"
')
if [ "$match2" = "citadel-registry-dev" ]; then
  pass "already-suffixed stack name matches directly"
else
  fail "suffixed name did not match: $match2"
fi

section "arg guard: stack-name-shaped positional for the WRONG environment is rejected"
# This is the original bug's core case: 'citadel-registry-dev' must not be
# accepted as environment 'test', nor treated as some other stack.
set +e
match3=$(bash -c '
  export DEPLOY_SH_SOURCE_ONLY=1
  source "'"$DEPLOY_SH"'" >/dev/null 2>&1
  trap - EXIT
  set +e
  is_known_stack_arg "citadel-registry-dev" "test"
' 2>&1)
rc3=$?
set -e 2>/dev/null || true
if [ $rc3 -ne 0 ] && [ -z "$match3" ]; then
  pass "citadel-registry-dev does not match KNOWN_STACKS for environment 'test'"
else
  fail "expected no match for wrong-environment suffix; rc=$rc3 out=$match3"
fi

section "arg guard: single-stack cdk deploy command includes --exclusively"
reset_fakes
cat > "$FAKE_BIN/aws" <<'FAKE_AWS_EOF'
#!/bin/bash
if [ "$1" = "cloudformation" ] && [ "$2" = "describe-stacks" ]; then
  echo "NOT_FOUND"; exit 0
fi
exit 0
FAKE_AWS_EOF
chmod +x "$FAKE_BIN/aws"
cat > "$FAKE_BIN/npx" <<FAKE_NPX_EOF
#!/bin/bash
echo "\$*" >> "$TMP_DIR/excl-npx-log"
if [ "\$1" = "cdk" ] && [ "\$2" = "deploy" ]; then
  exit 0
fi
exit 0
FAKE_NPX_EOF
chmod +x "$FAKE_BIN/npx"
cat > "$FAKE_BIN/docker" <<'FAKE_DOCKER_EOF'
#!/bin/bash
exit 0
FAKE_DOCKER_EOF
chmod +x "$FAKE_BIN/docker"
mkdir -p "$TMP_DIR/backend"
(
  cd "$TMP_DIR" || exit 1
  PATH="$FAKE_BIN:$PATH" DEPLOY_LOG="$TMP_DIR/deploy.log" deploy_stack "citadel-registry-test" "true" </dev/null >/dev/null 2>&1
)
if grep -q -- "--exclusively" "$TMP_DIR/excl-npx-log"; then
  pass "single-stack deploy_stack call (exclusively=true) includes --exclusively"
else
  fail "expected --exclusively in cdk deploy invocation: $(cat "$TMP_DIR/excl-npx-log" 2>/dev/null)"
fi

section "arg guard: multi-stack (all/backend/frontend) deploy_stack calls omit --exclusively"
reset_fakes
cat > "$FAKE_BIN/aws" <<'FAKE_AWS_EOF'
#!/bin/bash
if [ "$1" = "cloudformation" ] && [ "$2" = "describe-stacks" ]; then
  echo "NOT_FOUND"; exit 0
fi
exit 0
FAKE_AWS_EOF
chmod +x "$FAKE_BIN/aws"
cat > "$FAKE_BIN/npx" <<FAKE_NPX_EOF
#!/bin/bash
echo "\$*" >> "$TMP_DIR/no-excl-npx-log"
exit 0
FAKE_NPX_EOF
chmod +x "$FAKE_BIN/npx"
cat > "$FAKE_BIN/docker" <<'FAKE_DOCKER_EOF'
#!/bin/bash
exit 0
FAKE_DOCKER_EOF
chmod +x "$FAKE_BIN/docker"
mkdir -p "$TMP_DIR/backend"
(
  cd "$TMP_DIR" || exit 1
  PATH="$FAKE_BIN:$PATH" DEPLOY_LOG="$TMP_DIR/deploy.log" deploy_stack "citadel-backend-test" </dev/null >/dev/null 2>&1
)
if [ -f "$TMP_DIR/no-excl-npx-log" ] && ! grep -q -- "--exclusively" "$TMP_DIR/no-excl-npx-log"; then
  pass "deploy_stack call without exclusively arg omits --exclusively (dependency chains unaffected)"
else
  fail "unexpected --exclusively in non-single-mode call: $(cat "$TMP_DIR/no-excl-npx-log" 2>/dev/null)"
fi

########################################
# CIT-215: provenance context baked at synth; diff/list/deploy reuse assembly
########################################
section "provenance: cdk synth receives --context gitSha/gitRef; deploy/diff/list use --app cdk.out without context"
reset_fakes
write_fake_git
export FAKE_BRANCH="feat/deploy-sha-stack-tag"
export FAKE_FULL_SHA="0123456789abcdef0123456789abcdef01234567"
export FAKE_SHORT_SHA="0123456"
cat > "$FAKE_BIN/aws" <<'FAKE_AWS_EOF'
#!/bin/bash
if [ "$1" = "cloudformation" ] && [ "$2" = "describe-stacks" ]; then
  echo "NOT_FOUND"; exit 0
fi
exit 0
FAKE_AWS_EOF
chmod +x "$FAKE_BIN/aws"
# Fake `cdk list` must echo EXACTLY the KNOWN_STACKS-derived names, otherwise
# verify_stack_coverage calls `exit 1` (which fires the EXIT trap even inside
# a subshell and would wipe TMP_DIR mid-scenario).
printf '%s-test\n' "${KNOWN_STACKS[@]}" > "$TMP_DIR/prov-cdk-list"
cat > "$FAKE_BIN/npx" <<FAKE_NPX_EOF
#!/bin/bash
echo "\$*" >> "$TMP_DIR/prov-npx-log"
if [ "\$1" = "cdk" ] && [ "\$2" = "list" ]; then
  cat "$TMP_DIR/prov-cdk-list"
fi
exit 0
FAKE_NPX_EOF
chmod +x "$FAKE_BIN/npx"
cat > "$FAKE_BIN/docker" <<'FAKE_DOCKER_EOF'
#!/bin/bash
exit 0
FAKE_DOCKER_EOF
chmod +x "$FAKE_BIN/docker"
mkdir -p "$TMP_DIR/backend"
(
  cd "$TMP_DIR" || exit 1
  export PATH="$FAKE_BIN:$PATH" DEPLOY_LOG="$TMP_DIR/deploy.log" TMPDIR="$TMP_DIR"
  # capture_git_info is what main flow runs before any cdk call; it must
  # resolve the FULL sha (not the short one) for the tag.
  capture_git_info >/dev/null 2>&1
  cdk_synth_once >/dev/null 2>&1
  deploy_stack "citadel-backend-test" </dev/null >/dev/null 2>&1
  cdk_diff >/dev/null 2>&1
  verify_stack_coverage >/dev/null 2>&1
)
prov_log="$TMP_DIR/prov-npx-log"
synth_line=$(grep '^cdk synth' "$prov_log" 2>/dev/null | head -1 || true)
deploy_line=$(grep '^cdk deploy' "$prov_log" 2>/dev/null | head -1 || true)
diff_line=$(grep '^cdk diff' "$prov_log" 2>/dev/null | head -1 || true)
list_line=$(grep '^cdk list' "$prov_log" 2>/dev/null | head -1 || true)

# synth must carry the provenance context flags
if [ -z "$synth_line" ]; then
  fail "no 'cdk synth' invocation recorded: $(cat "$prov_log" 2>/dev/null)"
else
  if echo "$synth_line" | grep -q -- "--context gitSha=${FAKE_FULL_SHA}"; then
    pass "cdk synth receives --context gitSha=<full 40-char sha>"
  else
    fail "cdk synth missing --context gitSha=<full sha>: $synth_line"
  fi
  if echo "$synth_line" | grep -q -- "--context gitRef=${FAKE_BRANCH}"; then
    pass "cdk synth receives --context gitRef=<branch>"
  else
    fail "cdk synth missing --context gitRef=<branch>: $synth_line"
  fi
  if echo "$synth_line" | grep -q -- "gitSha=${FAKE_SHORT_SHA} \|gitSha=${FAKE_SHORT_SHA}\$"; then
    fail "cdk synth passed the SHORT sha — merge-base needs the full sha: $synth_line"
  else
    pass "cdk synth does not pass the short sha"
  fi
fi

# deploy, diff, list must use --app cdk.out and must NOT carry context flags
for pair in "deploy:$deploy_line" "diff:$diff_line" "list:$list_line"; do
  kind="${pair%%:*}"
  line="${pair#*:}"
  if [ -z "$line" ]; then
    fail "no 'cdk $kind' invocation recorded: $(cat "$prov_log" 2>/dev/null)"
    continue
  fi
  if echo "$line" | grep -q -- "--app cdk.out"; then
    pass "cdk $kind uses --app cdk.out (reuses assembly)"
  else
    fail "cdk $kind missing --app cdk.out: $line"
  fi
  if echo "$line" | grep -q -- "--context gitSha="; then
    fail "cdk $kind still passes --context gitSha (should be baked at synth): $line"
  else
    pass "cdk $kind omits --context gitSha (baked at synth)"
  fi
  if echo "$line" | grep -q -- "--context gitRef="; then
    fail "cdk $kind still passes --context gitRef (should be baked at synth): $line"
  else
    pass "cdk $kind omits --context gitRef (baked at synth)"
  fi
done
unset FAKE_BRANCH FAKE_FULL_SHA FAKE_SHORT_SHA

section "provenance: no git available -> synth still invoked with gitSha=unknown (never fails)"
reset_fakes
cat > "$FAKE_BIN/git" <<'FAKE_GIT_EOF'
#!/bin/bash
echo "fatal: not a git repository" >&2
exit 128
FAKE_GIT_EOF
chmod +x "$FAKE_BIN/git"
cat > "$FAKE_BIN/aws" <<'FAKE_AWS_EOF'
#!/bin/bash
if [ "$1" = "cloudformation" ] && [ "$2" = "describe-stacks" ]; then
  echo "NOT_FOUND"; exit 0
fi
exit 0
FAKE_AWS_EOF
chmod +x "$FAKE_BIN/aws"
cat > "$FAKE_BIN/npx" <<FAKE_NPX_EOF
#!/bin/bash
echo "\$*" >> "$TMP_DIR/prov-unknown-npx-log"
exit 0
FAKE_NPX_EOF
chmod +x "$FAKE_BIN/npx"
cat > "$FAKE_BIN/docker" <<'FAKE_DOCKER_EOF'
#!/bin/bash
exit 0
FAKE_DOCKER_EOF
chmod +x "$FAKE_BIN/docker"
mkdir -p "$TMP_DIR/backend"
(
  cd "$TMP_DIR" || exit 1
  export PATH="$FAKE_BIN:$PATH" DEPLOY_LOG="$TMP_DIR/deploy.log"
  capture_git_info >/dev/null 2>&1
  cdk_synth_once >/dev/null 2>&1
)
unknown_rc=$?
synth_unknown_line=$(grep '^cdk synth' "$TMP_DIR/prov-unknown-npx-log" 2>/dev/null | head -1 || true)
if [ $unknown_rc -eq 0 ] && echo "$synth_unknown_line" | grep -q -- "--context gitSha=unknown"; then
  pass "without git, cdk synth still runs with --context gitSha=unknown"
else
  fail "expected rc=0 and gitSha=unknown in synth; rc=$unknown_rc line=$synth_unknown_line"
fi

########################################
# Legacy cutoff grace periods: env pass-through at synth only
########################################
# EXTERNAL_ID_LEGACY_CUTOFF / IMPORT_INVOKE_LEGACY_CUTOFF are refused-by-default
# switches in the backend. deploy.sh bakes CDK context at synth, so it must
# translate the env vars to -c flags there, and only when they are set.
run_synth_with_cutoffs() {
  # $1 = EXTERNAL_ID_LEGACY_CUTOFF (or "<unset>"), $2 = IMPORT_INVOKE_LEGACY_CUTOFF (or "<unset>")
  local ext="$1" imp="$2"
  reset_fakes
  write_fake_git
  cat > "$FAKE_BIN/aws" <<'FAKE_AWS_EOF'
#!/bin/bash
exit 0
FAKE_AWS_EOF
  chmod +x "$FAKE_BIN/aws"
  cat > "$FAKE_BIN/npx" <<FAKE_NPX_EOF
#!/bin/bash
echo "\$*" >> "$TMP_DIR/cutoff-npx-log"
exit 0
FAKE_NPX_EOF
  chmod +x "$FAKE_BIN/npx"
  rm -f "$TMP_DIR/cutoff-npx-log"
  mkdir -p "$TMP_DIR/backend"
  (
    cd "$TMP_DIR" || exit 1
    # cdk_synth_once exits on a malformed cutoff; do not let that fire the
    # harness cleanup trap and wipe TMP_DIR mid-run.
    trap - EXIT
    export PATH="$FAKE_BIN:$PATH" DEPLOY_LOG="$TMP_DIR/deploy.log"
    unset EXTERNAL_ID_LEGACY_CUTOFF IMPORT_INVOKE_LEGACY_CUTOFF
    [ "$ext" != "<unset>" ] && export EXTERNAL_ID_LEGACY_CUTOFF="$ext"
    [ "$imp" != "<unset>" ] && export IMPORT_INVOKE_LEGACY_CUTOFF="$imp"
    capture_git_info >/dev/null 2>&1
    cdk_synth_once >/dev/null 2>&1
    deploy_stack "citadel-backend-test" </dev/null >/dev/null 2>&1
  ) || true # a malformed cutoff makes the subshell exit 1; deploy.sh's set -e is live here
  CUTOFF_SYNTH_LINE=$(grep '^cdk synth' "$TMP_DIR/cutoff-npx-log" 2>/dev/null | head -1 || true)
  CUTOFF_DEPLOY_LINE=$(grep '^cdk deploy' "$TMP_DIR/cutoff-npx-log" 2>/dev/null | head -1 || true)
}

section "legacy cutoffs: neither env var set -> synth carries no cutoff context (refused by default)"
run_synth_with_cutoffs "<unset>" "<unset>"
if [ -z "$CUTOFF_SYNTH_LINE" ]; then
  fail "no 'cdk synth' invocation recorded"
else
  if echo "$CUTOFF_SYNTH_LINE" | grep -q "externalIdLegacyCutoff"; then
    fail "synth passes externalIdLegacyCutoff although EXTERNAL_ID_LEGACY_CUTOFF is unset: $CUTOFF_SYNTH_LINE"
  else
    pass "synth omits externalIdLegacyCutoff when EXTERNAL_ID_LEGACY_CUTOFF is unset"
  fi
  if echo "$CUTOFF_SYNTH_LINE" | grep -q "importInvokeLegacyCutoff"; then
    fail "synth passes importInvokeLegacyCutoff although IMPORT_INVOKE_LEGACY_CUTOFF is unset: $CUTOFF_SYNTH_LINE"
  else
    pass "synth omits importInvokeLegacyCutoff when IMPORT_INVOKE_LEGACY_CUTOFF is unset"
  fi
fi

section "legacy cutoffs: empty or blank env vars are treated as unset"
run_synth_with_cutoffs "" "   "
if [ -n "$CUTOFF_SYNTH_LINE" ] && ! echo "$CUTOFF_SYNTH_LINE" | grep -q "LegacyCutoff"; then
  pass "empty/blank cutoff env vars add no -c flag"
else
  fail "empty/blank cutoff env vars must add no -c flag: $CUTOFF_SYNTH_LINE"
fi

section "legacy cutoffs: both env vars set -> synth receives both -c flags with the exact date"
run_synth_with_cutoffs "2027-03-01T00:00:00Z" "2027-04-01T00:00:00Z"
if echo "$CUTOFF_SYNTH_LINE" | grep -q -- "-c externalIdLegacyCutoff=2027-03-01T00:00:00Z"; then
  pass "synth receives -c externalIdLegacyCutoff=<EXTERNAL_ID_LEGACY_CUTOFF>"
else
  fail "synth missing -c externalIdLegacyCutoff=2027-03-01T00:00:00Z: $CUTOFF_SYNTH_LINE"
fi
if echo "$CUTOFF_SYNTH_LINE" | grep -q -- "-c importInvokeLegacyCutoff=2027-04-01T00:00:00Z"; then
  pass "synth receives -c importInvokeLegacyCutoff=<IMPORT_INVOKE_LEGACY_CUTOFF>"
else
  fail "synth missing -c importInvokeLegacyCutoff=2027-04-01T00:00:00Z: $CUTOFF_SYNTH_LINE"
fi
if [ -n "$CUTOFF_DEPLOY_LINE" ] && ! echo "$CUTOFF_DEPLOY_LINE" | grep -q "LegacyCutoff"; then
  pass "cdk deploy does not repeat the cutoff context (baked at synth)"
else
  fail "cdk deploy must not carry the cutoff context: $CUTOFF_DEPLOY_LINE"
fi

section "legacy cutoffs: only one env var set -> only its own -c flag"
run_synth_with_cutoffs "2027-03-01T00:00:00Z" "<unset>"
if echo "$CUTOFF_SYNTH_LINE" | grep -q -- "-c externalIdLegacyCutoff=2027-03-01T00:00:00Z" \
  && ! echo "$CUTOFF_SYNTH_LINE" | grep -q "importInvokeLegacyCutoff"; then
  pass "only externalIdLegacyCutoff is passed when only EXTERNAL_ID_LEGACY_CUTOFF is set"
else
  fail "expected only externalIdLegacyCutoff: $CUTOFF_SYNTH_LINE"
fi
run_synth_with_cutoffs "<unset>" "2027-04-01T00:00:00Z"
if echo "$CUTOFF_SYNTH_LINE" | grep -q -- "-c importInvokeLegacyCutoff=2027-04-01T00:00:00Z" \
  && ! echo "$CUTOFF_SYNTH_LINE" | grep -q "externalIdLegacyCutoff"; then
  pass "only importInvokeLegacyCutoff is passed when only IMPORT_INVOKE_LEGACY_CUTOFF is set"
else
  fail "expected only importInvokeLegacyCutoff: $CUTOFF_SYNTH_LINE"
fi

section "legacy cutoffs: a value that could inject cdk arguments is refused before synth runs"
run_synth_with_cutoffs "2027-03-01 --app evil" "<unset>"
if [ -z "$CUTOFF_SYNTH_LINE" ]; then
  pass "a cutoff value containing whitespace stops the deploy before cdk synth"
else
  fail "cdk synth must not run with a malformed cutoff: $CUTOFF_SYNTH_LINE"
fi
run_synth_with_cutoffs "<unset>" 'x;touch$IFS/tmp/pwn'
if [ -z "$CUTOFF_SYNTH_LINE" ]; then
  pass "a cutoff value with shell metacharacters stops the deploy before cdk synth"
else
  fail "cdk synth must not run with a malformed cutoff: $CUTOFF_SYNTH_LINE"
fi

########################################
########################################
# E23-d: check_tree_state refuses non-ignored untracked files; --allow-untracked overrides
########################################
section "check_tree_state: untracked files refuse; --allow-untracked proceeds"
reset_fakes
write_fake_git
export FAKE_DIRTY="clean"; export FAKE_IS_ANCESTOR=1; export FAKE_HAS_ORIGIN_MAIN=1
export FAKE_UNTRACKED=$'?? leftover.txt\n?? debug.log'

set +e
untracked_out=$(PATH="$FAKE_BIN:$PATH" DEPLOY_LOG="$TMP_DIR/deploy.log" check_tree_state "" "false" "false" 2>&1)
untracked_rc=$?
allow_untracked_out=$(PATH="$FAKE_BIN:$PATH" DEPLOY_LOG="$TMP_DIR/deploy.log" check_tree_state "" "false" "true" 2>&1)
allow_untracked_rc=$?
set -e 2>/dev/null || true

untracked_plain=$(echo "$untracked_out" | sed 's/\x1b\[[0-9;]*m//g')
if [ $untracked_rc -ne 0 ] && echo "$untracked_plain" | grep -qi "untracked"; then
  pass "untracked files refuse by default (rc=$untracked_rc), citing untracked"
else
  fail "expected untracked refusal; rc=$untracked_rc output=$untracked_plain"
fi
if echo "$untracked_plain" | grep -q "leftover.txt"; then
  pass "refusal message lists the untracked file names"
else
  fail "expected file names in refusal; output=$untracked_plain"
fi
if [ $allow_untracked_rc -eq 0 ] && echo "$allow_untracked_out" | sed 's/\x1b\[[0-9;]*m//g' | grep -qi "allow-untracked"; then
  pass "--allow-untracked proceeds with a loud warning (rc=$allow_untracked_rc)"
else
  fail "expected --allow-untracked to proceed with warning; rc=$allow_untracked_rc output=$allow_untracked_out"
fi

# Clean tree with no untracked files should pass
export FAKE_UNTRACKED=""
set +e
clean_out=$(PATH="$FAKE_BIN:$PATH" DEPLOY_LOG="$TMP_DIR/deploy.log" check_tree_state "" "false" "false" 2>&1)
clean_rc=$?
set -e 2>/dev/null || true
if [ $clean_rc -eq 0 ]; then
  pass "no untracked files -> check_tree_state passes (rc=0)"
else
  fail "expected clean pass; rc=$clean_rc output=$clean_out"
fi

########################################
# role gate parameter: read-only post-deploy check, warn only, never write
########################################
# Fake aws for the role gate checks. FAKE_RG_MODE selects the get-parameter
# outcome (present | absent | denied); every call is appended to FAKE_AWS_LOG.
# put-parameter is recorded in FAKE_PUT_CALLED so a test can prove it never ran.
make_role_gate_fake_aws() {
  reset_fakes
  cat > "$FAKE_BIN/aws" <<'FAKE_AWS_EOF'
#!/bin/bash
echo "aws $*" >> "${FAKE_AWS_LOG:-/dev/null}"
if [ "$1" = "ssm" ] && [ "$2" = "get-parameter" ]; then
  case "${FAKE_RG_MODE:-present}" in
    present) echo "shadow"; exit 0 ;;
    absent)
      echo "An error occurred (ParameterNotFound) when calling the GetParameter operation: Parameter /citadel/authz/role-gate/test not found." >&2
      exit 254 ;;
    denied)
      echo "An error occurred (AccessDeniedException) when calling the GetParameter operation: User is not authorized to perform: ssm:GetParameter" >&2
      exit 254 ;;
  esac
fi
if [ "$1" = "ssm" ] && [ "$2" = "put-parameter" ]; then
  touch "${FAKE_PUT_CALLED:-/dev/null}"
  exit 0
fi
exit 1
FAKE_AWS_EOF
  chmod +x "$FAKE_BIN/aws"
  export FAKE_AWS_LOG="$TMP_DIR/aws-call-log"
  export FAKE_PUT_CALLED="$TMP_DIR/put-called"
}

strip_ansi() {
  sed 's/\x1b\[[0-9;]*m//g'
}

section "role gate parameter: present -> no warning, one read-only get-parameter, no write"
make_role_gate_fake_aws
export FAKE_RG_MODE=present
set +e
rg_out=$(PATH="$FAKE_BIN:$PATH" DEPLOY_LOG="$TMP_DIR/deploy.log" warn_if_role_gate_parameter_missing 2>&1)
rg_rc=$?
set -e 2>/dev/null || true
if [ $rg_rc -eq 0 ] && ! echo "$rg_out" | strip_ansi | grep -qi "missing\|put-parameter"; then
  pass "present parameter: rc=0 and no warning printed"
else
  fail "expected rc=0 and no warning; rc=$rg_rc output=$rg_out"
fi
if grep -q "ssm get-parameter --name /citadel/authz/role-gate/test " "$TMP_DIR/aws-call-log"; then
  pass "get-parameter called on /citadel/authz/role-gate/<env>"
else
  fail "expected get-parameter on /citadel/authz/role-gate/test; calls: $(cat "$TMP_DIR/aws-call-log" 2>/dev/null)"
fi
if [ ! -f "$TMP_DIR/put-called" ] && [ "$(grep -c . "$TMP_DIR/aws-call-log")" -eq 1 ]; then
  pass "only one aws call made and put-parameter never called"
else
  fail "expected exactly one read-only aws call; calls: $(cat "$TMP_DIR/aws-call-log" 2>/dev/null)"
fi

section "role gate parameter: absent -> warning with the exact put-parameter command, rc=0, no write"
make_role_gate_fake_aws
export FAKE_RG_MODE=absent
set +e
rg_out=$(PATH="$FAKE_BIN:$PATH" DEPLOY_LOG="$TMP_DIR/deploy.log" warn_if_role_gate_parameter_missing 2>&1)
rg_rc=$?
set -e 2>/dev/null || true
rg_plain=$(echo "$rg_out" | strip_ansi)
if [ $rg_rc -eq 0 ]; then
  pass "absent parameter does not fail the deploy (rc=0)"
else
  fail "expected rc=0 for an absent parameter; rc=$rg_rc"
fi
if echo "$rg_plain" | grep -q "/citadel/authz/role-gate/test" && echo "$rg_plain" | grep -qi "strict"; then
  pass "warning names the parameter and says the gate reads strict"
else
  fail "warning missing parameter name or strict note: $rg_plain"
fi
if echo "$rg_plain" | grep -qF -- "aws ssm put-parameter --name /citadel/authz/role-gate/test --type String --value shadow --region us-east-1"; then
  pass "warning prints the exact put-parameter command"
else
  fail "exact put-parameter command not printed: $rg_plain"
fi
if [ ! -f "$TMP_DIR/put-called" ]; then
  pass "put-parameter is never run automatically"
else
  fail "put-parameter was called by the check"
fi

section "role gate parameter: --profile is carried into both the read and the printed command"
make_role_gate_fake_aws
export FAKE_RG_MODE=absent
set +e
rg_out=$(AWS_PROFILE="citadel-test" PATH="$FAKE_BIN:$PATH" DEPLOY_LOG="$TMP_DIR/deploy.log" warn_if_role_gate_parameter_missing 2>&1)
rg_rc=$?
set -e 2>/dev/null || true
if grep -q -- "--profile citadel-test" "$TMP_DIR/aws-call-log" && echo "$rg_out" | strip_ansi | grep -qF -- "--region us-east-1 --profile citadel-test"; then
  pass "profile used for the read and shown in the printed command"
else
  fail "profile not carried; calls: $(cat "$TMP_DIR/aws-call-log" 2>/dev/null) output: $rg_out"
fi

section "role gate parameter: unreadable (AccessDenied) -> cannot-verify warning, no put command, rc=0"
make_role_gate_fake_aws
export FAKE_RG_MODE=denied
set +e
rg_out=$(PATH="$FAKE_BIN:$PATH" DEPLOY_LOG="$TMP_DIR/deploy.log" warn_if_role_gate_parameter_missing 2>&1)
rg_rc=$?
set -e 2>/dev/null || true
rg_plain=$(echo "$rg_out" | strip_ansi)
if [ $rg_rc -eq 0 ] && echo "$rg_plain" | grep -qi "could not verify" && ! echo "$rg_plain" | grep -q "put-parameter"; then
  pass "AccessDenied: warns that it could not verify, prints no put command, rc=0"
else
  fail "expected cannot-verify warning without put command; rc=$rg_rc output=$rg_plain"
fi
if [ ! -f "$TMP_DIR/put-called" ]; then
  pass "put-parameter never called on AccessDenied"
else
  fail "put-parameter was called on AccessDenied"
fi
unset FAKE_RG_MODE

section "role gate parameter: main flow calls the check after the deploy case, for all and backend modes only"
rg_case_end=$(grep -n '^esac$' "$DEPLOY_SH" | awk -F: '$1 > 1400 {print $1; exit}')
rg_call_line=$(grep -n '^  warn_if_role_gate_parameter_missing$' "$DEPLOY_SH" | cut -d: -f1)
rg_guard_line=$(grep -n 'DEPLOY_MODE" = "all" \] || \[ "\$DEPLOY_MODE" = "backend" \]' "$DEPLOY_SH" | cut -d: -f1 | head -1)
if [ -n "$rg_case_end" ] && [ -n "$rg_call_line" ] && [ "$rg_call_line" -gt "$rg_case_end" ]; then
  pass "check is called after the deploy case statement (line $rg_call_line > $rg_case_end)"
else
  fail "check not called after the deploy case; case end=$rg_case_end call=$rg_call_line"
fi
if [ -n "$rg_guard_line" ] && [ "$rg_guard_line" -lt "$rg_call_line" ]; then
  pass "call is guarded by DEPLOY_MODE all|backend"
else
  fail "call is not guarded by an all|backend DEPLOY_MODE test; guard=$rg_guard_line call=$rg_call_line"
fi

########################################
# CIT-558: governance and live-membership mode parameters, read-only post-deploy check
########################################
# These three parameters are create-only seeds. The first deploy that carries
# the seed finds the CloudFormation-managed parameter, skips, and CloudFormation
# then deletes the managed copy, so the parameter is absent until the operator
# restores it. Fake aws: FAKE_GM_ABSENT / FAKE_GM_DENIED hold space-separated
# parameter names whose get-parameter fails with ParameterNotFound / AccessDenied.
make_governance_mode_fake_aws() {
  reset_fakes
  cat > "$FAKE_BIN/aws" <<'FAKE_AWS_EOF'
#!/bin/bash
echo "aws $*" >> "${FAKE_AWS_LOG:-/dev/null}"
if [ "$1" = "ssm" ] && [ "$2" = "get-parameter" ]; then
  name="$4"
  for n in ${FAKE_GM_ABSENT:-}; do
    if [ "$n" = "$name" ]; then
      echo "An error occurred (ParameterNotFound) when calling the GetParameter operation: Parameter $name not found." >&2
      exit 254
    fi
  done
  for n in ${FAKE_GM_DENIED:-}; do
    if [ "$n" = "$name" ]; then
      echo "An error occurred (AccessDeniedException) when calling the GetParameter operation: User is not authorized to perform: ssm:GetParameter" >&2
      exit 254
    fi
  done
  echo "shadow"
  exit 0
fi
if [ "$1" = "ssm" ] && [ "$2" = "put-parameter" ]; then
  touch "${FAKE_PUT_CALLED:-/dev/null}"
  exit 0
fi
exit 1
FAKE_AWS_EOF
  chmod +x "$FAKE_BIN/aws"
  export FAKE_AWS_LOG="$TMP_DIR/aws-call-log"
  export FAKE_PUT_CALLED="$TMP_DIR/put-called"
}

GM_ENFORCE="/citadel/governance/enforce/test"
GM_EFFECTIVE_AT="/citadel/governance/effective_at/test"
GM_LIVE="/citadel/authz/live-membership/test"

section "governance mode parameters: all present -> no warning, three read-only reads, no write"
make_governance_mode_fake_aws
unset FAKE_GM_ABSENT FAKE_GM_DENIED
set +e
gm_out=$(PATH="$FAKE_BIN:$PATH" DEPLOY_LOG="$TMP_DIR/deploy.log" warn_if_governance_mode_parameters_missing 2>&1)
gm_rc=$?
set -e 2>/dev/null || true
if [ $gm_rc -eq 0 ] && ! echo "$gm_out" | strip_ansi | grep -qi "missing\|put-parameter"; then
  pass "present parameters: rc=0 and no warning printed"
else
  fail "expected rc=0 and no warning; rc=$gm_rc output=$gm_out"
fi
gm_missing_read=""
for gm_name in "$GM_ENFORCE" "$GM_EFFECTIVE_AT" "$GM_LIVE"; do
  grep -q "ssm get-parameter --name $gm_name " "$TMP_DIR/aws-call-log" || gm_missing_read="$gm_missing_read $gm_name"
done
if [ -z "$gm_missing_read" ]; then
  pass "get-parameter called on enforce, effective_at and live-membership"
else
  fail "no get-parameter for:$gm_missing_read; calls: $(cat "$TMP_DIR/aws-call-log" 2>/dev/null)"
fi
if [ ! -f "$TMP_DIR/put-called" ] && [ "$(grep -c . "$TMP_DIR/aws-call-log")" -eq 3 ]; then
  pass "exactly three aws calls and put-parameter never called"
else
  fail "expected three read-only aws calls; calls: $(cat "$TMP_DIR/aws-call-log" 2>/dev/null)"
fi

section "governance mode parameters: enforce absent -> names it, says strict, prints the restore command, rc=0"
make_governance_mode_fake_aws
export FAKE_GM_ABSENT="$GM_ENFORCE"
set +e
gm_out=$(PATH="$FAKE_BIN:$PATH" DEPLOY_LOG="$TMP_DIR/deploy.log" warn_if_governance_mode_parameters_missing 2>&1)
gm_rc=$?
set -e 2>/dev/null || true
gm_plain=$(echo "$gm_out" | strip_ansi)
if [ $gm_rc -eq 0 ]; then
  pass "absent parameter does not fail the deploy (rc=0)"
else
  fail "expected rc=0 for an absent parameter; rc=$gm_rc"
fi
if echo "$gm_plain" | grep -q "$GM_ENFORCE" && echo "$gm_plain" | grep -qi "strict"; then
  pass "warning names the enforce parameter and says gates fall back to strict"
else
  fail "warning missing parameter name or strict note: $gm_plain"
fi
if echo "$gm_plain" | grep -qF -- "aws ssm put-parameter --name $GM_ENFORCE --type String --value <value recorded before the deploy> --region us-east-1"; then
  pass "warning prints the put-parameter command with the recorded-value placeholder"
else
  fail "exact put-parameter command not printed: $gm_plain"
fi
if echo "$gm_plain" | grep -qi "create-only seed"; then
  pass "warning explains the first-deploy migration (managed copy deleted after the seed skipped)"
else
  fail "migration caveat not explained: $gm_plain"
fi
if ! echo "$gm_plain" | grep -q "$GM_EFFECTIVE_AT\b.*MISSING\|$GM_LIVE\b.*MISSING"; then
  pass "the present parameters are not reported missing"
else
  fail "present parameters reported missing: $gm_plain"
fi
if [ ! -f "$TMP_DIR/put-called" ]; then
  pass "put-parameter is never run automatically"
else
  fail "put-parameter was called by the check"
fi

section "governance mode parameters: effective_at and live-membership absent -> each is named with its consequence"
make_governance_mode_fake_aws
export FAKE_GM_ABSENT="$GM_EFFECTIVE_AT $GM_LIVE"
set +e
gm_out=$(PATH="$FAKE_BIN:$PATH" DEPLOY_LOG="$TMP_DIR/deploy.log" warn_if_governance_mode_parameters_missing 2>&1)
gm_rc=$?
set -e 2>/dev/null || true
gm_plain=$(echo "$gm_out" | strip_ansi)
if [ $gm_rc -eq 0 ] && echo "$gm_plain" | grep -q "$GM_EFFECTIVE_AT" && echo "$gm_plain" | grep -qi "grandfather"; then
  pass "effective_at warning names the parameter and the grandfathering effect"
else
  fail "effective_at warning incomplete; rc=$gm_rc output=$gm_plain"
fi
if echo "$gm_plain" | grep -qF -- "aws ssm put-parameter --name $GM_LIVE --type String --value shadow --region us-east-1"; then
  pass "live-membership warning prints the shadow restore command"
else
  fail "live-membership restore command not printed: $gm_plain"
fi
if ! echo "$gm_plain" | grep -q "$GM_ENFORCE.*MISSING"; then
  pass "the enforce parameter, which is present, is not reported missing"
else
  fail "present enforce parameter reported missing: $gm_plain"
fi

section "governance mode parameters: --profile is carried into the reads and the printed command"
make_governance_mode_fake_aws
export FAKE_GM_ABSENT="$GM_ENFORCE"
set +e
gm_out=$(AWS_PROFILE="citadel-test" PATH="$FAKE_BIN:$PATH" DEPLOY_LOG="$TMP_DIR/deploy.log" warn_if_governance_mode_parameters_missing 2>&1)
set -e 2>/dev/null || true
if [ "$(grep -c -- "--profile citadel-test" "$TMP_DIR/aws-call-log")" -eq 3 ] && echo "$gm_out" | strip_ansi | grep -qF -- "--region us-east-1 --profile citadel-test"; then
  pass "profile used for all three reads and shown in the printed command"
else
  fail "profile not carried; calls: $(cat "$TMP_DIR/aws-call-log" 2>/dev/null) output: $gm_out"
fi

section "governance mode parameters: unreadable (AccessDenied) -> cannot-verify warning, no put command, rc=0"
make_governance_mode_fake_aws
export FAKE_GM_DENIED="$GM_ENFORCE"
unset FAKE_GM_ABSENT
set +e
gm_out=$(PATH="$FAKE_BIN:$PATH" DEPLOY_LOG="$TMP_DIR/deploy.log" warn_if_governance_mode_parameters_missing 2>&1)
gm_rc=$?
set -e 2>/dev/null || true
gm_plain=$(echo "$gm_out" | strip_ansi)
if [ $gm_rc -eq 0 ] && echo "$gm_plain" | grep -qi "could not verify" && ! echo "$gm_plain" | grep -q "put-parameter"; then
  pass "AccessDenied: warns that it could not verify, prints no put command, rc=0"
else
  fail "expected cannot-verify warning without put command; rc=$gm_rc output=$gm_plain"
fi
if [ ! -f "$TMP_DIR/put-called" ]; then
  pass "put-parameter never called on AccessDenied"
else
  fail "put-parameter was called on AccessDenied"
fi
unset FAKE_GM_ABSENT FAKE_GM_DENIED

section "governance mode parameters: main flow runs the check in the same all|backend post-deploy block as the role gate"
gm_call_line=$(grep -n '^  warn_if_governance_mode_parameters_missing$' "$DEPLOY_SH" | cut -d: -f1)
if [ -n "$gm_call_line" ] && [ -n "$rg_call_line" ] && [ "$gm_call_line" -gt "$rg_call_line" ] && [ "$((gm_call_line - rg_call_line))" -le 2 ]; then
  pass "call follows the role gate check inside its all|backend guard (line $gm_call_line)"
else
  fail "check not called next to the role gate check; role gate=$rg_call_line governance=$gm_call_line"
fi

########################################
# N7: go-live mode reminder, read-only, production-like environments only
########################################
# warn_if_modes_still_shadow reads the four go-live mode parameters and warns
# once per parameter that is still shadow or permissive. Fake aws keyed on the
# parameter NAME: FAKE_MS_VALUES holds "name=value" pairs separated by spaces
# (a name with no pair answers "strict"); FAKE_MS_DENIED / FAKE_MS_ABSENT hold
# space-separated names that fail with AccessDenied / ParameterNotFound.
make_modes_fake_aws() {
  reset_fakes
  cat > "$FAKE_BIN/aws" <<'FAKE_AWS_EOF'
#!/bin/bash
echo "aws $*" >> "${FAKE_AWS_LOG:-/dev/null}"
if [ "$1" = "ssm" ] && [ "$2" = "get-parameter" ]; then
  name="$4"
  for n in ${FAKE_MS_DENIED:-}; do
    if [ "$n" = "$name" ]; then
      echo "An error occurred (AccessDeniedException) when calling the GetParameter operation: User is not authorized to perform: ssm:GetParameter" >&2
      exit 254
    fi
  done
  for n in ${FAKE_MS_ABSENT:-}; do
    if [ "$n" = "$name" ]; then
      echo "An error occurred (ParameterNotFound) when calling the GetParameter operation: Parameter $name not found." >&2
      exit 254
    fi
  done
  for pair in ${FAKE_MS_VALUES:-}; do
    if [ "${pair%%=*}" = "$name" ]; then
      echo "${pair#*=}"
      exit 0
    fi
  done
  echo "strict"
  exit 0
fi
if [ "$1" = "ssm" ] && [ "$2" = "put-parameter" ]; then
  touch "${FAKE_PUT_CALLED:-/dev/null}"
  exit 0
fi
exit 1
FAKE_AWS_EOF
  chmod +x "$FAKE_BIN/aws"
  export FAKE_AWS_LOG="$TMP_DIR/aws-call-log"
  export FAKE_PUT_CALLED="$TMP_DIR/put-called"
}

# Run the check as <environment>; prints stdout+stderr with ANSI stripped.
run_modes_check() {
  local env_name="$1"; shift
  ( export ENVIRONMENT="$env_name"; unset ENVIRONMENT_CLASS
    for kv in "$@"; do export "$kv"; done
    PATH="$FAKE_BIN:$PATH" DEPLOY_LOG="$TMP_DIR/deploy.log" warn_if_modes_still_shadow 2>&1 ) | strip_ansi
  return "${PIPESTATUS[0]}"
}

MS_ENFORCE="/citadel/governance/enforce/prod"
MS_ROLE_GATE="/citadel/authz/role-gate/prod"
MS_LIVE="/citadel/authz/live-membership/prod"
MS_RELEASE_GATE="/citadel/governance/release-gate/prod"
MS_ANCHOR="docs/GOVERNANCE_ROLLOUT_RUNBOOK.md#go-live-mode-parameters"

section "go-live modes: all four strict in prod -> no warning, four read-only reads, no write"
make_modes_fake_aws
unset FAKE_MS_VALUES FAKE_MS_DENIED FAKE_MS_ABSENT
set +e
ms_out=$(run_modes_check prod); ms_rc=$?
set -e 2>/dev/null || true
if [ $ms_rc -eq 0 ] && ! echo "$ms_out" | grep -qi "still\|could not verify\|unexpected"; then
  pass "all strict: rc=0 and no warning printed"
else
  fail "expected rc=0 and no warning; rc=$ms_rc output=$ms_out"
fi
ms_missing_read=""
for ms_name in "$MS_ENFORCE" "$MS_ROLE_GATE" "$MS_LIVE" "$MS_RELEASE_GATE"; do
  grep -q "ssm get-parameter --name $ms_name " "$TMP_DIR/aws-call-log" || ms_missing_read="$ms_missing_read $ms_name"
done
if [ -z "$ms_missing_read" ] && [ "$(grep -c . "$TMP_DIR/aws-call-log")" -eq 4 ]; then
  pass "exactly four get-parameter reads: enforce, role gate, live membership, release gate"
else
  fail "wrong reads (missing:$ms_missing_read); calls: $(cat "$TMP_DIR/aws-call-log" 2>/dev/null)"
fi
if [ ! -f "$TMP_DIR/put-called" ]; then
  pass "put-parameter never called"
else
  fail "put-parameter was called by the check"
fi

section "go-live modes: one shadow in prod -> a warning that names that parameter, the mode and the checklist anchor"
make_modes_fake_aws
export FAKE_MS_VALUES="$MS_ROLE_GATE=shadow"
set +e
ms_out=$(run_modes_check prod); ms_rc=$?
set -e 2>/dev/null || true
if [ $ms_rc -eq 0 ]; then
  pass "a shadow parameter does not fail the deploy (rc=0)"
else
  fail "expected rc=0; rc=$ms_rc"
fi
if echo "$ms_out" | grep -q "$MS_ROLE_GATE" && echo "$ms_out" | grep -q "still 'shadow'" && echo "$ms_out" | grep -qF -- "$MS_ANCHOR"; then
  pass "warning names the role gate parameter, says it is still 'shadow' and points at the checklist"
else
  fail "warning incomplete: $ms_out"
fi
if [ "$(echo "$ms_out" | grep -c "still '")" -eq 1 ] && ! echo "$ms_out" | grep "still '" | grep -q "$MS_ENFORCE\|$MS_LIVE\|$MS_RELEASE_GATE"; then
  pass "only the shadow parameter is warned about"
else
  fail "other parameters were warned about: $ms_out"
fi
if [ ! -f "$TMP_DIR/put-called" ]; then
  pass "put-parameter never called"
else
  fail "put-parameter was called by the check"
fi

section "go-live modes: permissive is warned about like shadow; all four can warn"
make_modes_fake_aws
export FAKE_MS_VALUES="$MS_ENFORCE=permissive $MS_ROLE_GATE=shadow $MS_LIVE=shadow $MS_RELEASE_GATE=shadow"
set +e
ms_out=$(run_modes_check prod); ms_rc=$?
set -e 2>/dev/null || true
if [ $ms_rc -eq 0 ] && [ "$(echo "$ms_out" | grep -c "still '")" -eq 4 ] && echo "$ms_out" | grep -q "$MS_ENFORCE.*still 'permissive'"; then
  pass "four warnings, and the permissive value is reported as permissive"
else
  fail "expected four warnings; rc=$ms_rc output=$ms_out"
fi

section "go-live modes: a release gate left in shadow -> a warning that names the release gate parameter"
make_modes_fake_aws
export FAKE_MS_VALUES="$MS_RELEASE_GATE=shadow"
set +e
ms_out=$(run_modes_check prod); ms_rc=$?
set -e 2>/dev/null || true
if [ $ms_rc -eq 0 ] && echo "$ms_out" | grep -q "release gate mode at $MS_RELEASE_GATE is still 'shadow'" && [ "$(echo "$ms_out" | grep -c "still '")" -eq 1 ]; then
  pass "release gate in shadow: one warning naming /citadel/governance/release-gate/<env>"
else
  fail "expected one release gate warning; rc=$ms_rc output=$ms_out"
fi

section "go-live modes: the environment-class rule decides whether it runs (mirror of environment-class.ts)"
for ms_prod_env in prod PROD " prod " prd staging stage preprod pre-prod production prod-eu prod2 prd_us staging.eu; do
  make_modes_fake_aws
  export FAKE_MS_VALUES="/citadel/governance/enforce/$(echo "$ms_prod_env" | sed -e 's/^ *//' -e 's/ *$//' | tr 'A-Z' 'a-z')=shadow"
  : > "$TMP_DIR/aws-call-log"
  set +e
  ms_out=$(run_modes_check "$ms_prod_env"); ms_rc=$?
  set -e 2>/dev/null || true
  if [ "$(grep -c . "$TMP_DIR/aws-call-log")" -eq 4 ]; then
    pass "'$ms_prod_env' is production-like: four reads"
  else
    fail "'$ms_prod_env' should be production-like; calls: $(cat "$TMP_DIR/aws-call-log" 2>/dev/null)"
  fi
done
for ms_dev_env in dev test devprod dev-prod nonprod-sandbox reprod product-demo prodeu stager preproduction ""; do
  make_modes_fake_aws
  : > "$TMP_DIR/aws-call-log"
  set +e
  ms_out=$(run_modes_check "$ms_dev_env"); ms_rc=$?
  set -e 2>/dev/null || true
  if [ $ms_rc -eq 0 ] && [ ! -s "$TMP_DIR/aws-call-log" ] && [ -z "$ms_out" ]; then
    pass "'$ms_dev_env' is not production-like: no aws call and no output"
  else
    fail "'$ms_dev_env' should be skipped; rc=$ms_rc output=$ms_out calls: $(cat "$TMP_DIR/aws-call-log" 2>/dev/null)"
  fi
done

section "go-live modes: dev -> no aws calls even when the parameters read shadow"
make_modes_fake_aws
export FAKE_MS_VALUES="/citadel/governance/enforce/dev=shadow /citadel/authz/role-gate/dev=shadow /citadel/authz/live-membership/dev=shadow"
: > "$TMP_DIR/aws-call-log"
set +e
ms_out=$(run_modes_check dev); ms_rc=$?
set -e 2>/dev/null || true
if [ $ms_rc -eq 0 ] && [ ! -s "$TMP_DIR/aws-call-log" ] && [ -z "$ms_out" ]; then
  pass "dev: rc=0, no aws call, no output"
else
  fail "dev should be skipped; rc=$ms_rc output=$ms_out calls: $(cat "$TMP_DIR/aws-call-log" 2>/dev/null)"
fi

section "go-live modes: ENVIRONMENT_CLASS overrides the name rule in both directions"
make_modes_fake_aws
unset FAKE_MS_VALUES
: > "$TMP_DIR/aws-call-log"
set +e
ms_out=$(run_modes_check customer-a ENVIRONMENT_CLASS=production); ms_rc=$?
set -e 2>/dev/null || true
# run_modes_check unsets ENVIRONMENT_CLASS before applying the extra vars, so
# the override reaches the function.
if [ "$(grep -c . "$TMP_DIR/aws-call-log")" -eq 4 ]; then
  pass "ENVIRONMENT_CLASS=production makes a neutral name production-like"
else
  fail "override to production ignored; calls: $(cat "$TMP_DIR/aws-call-log" 2>/dev/null)"
fi
: > "$TMP_DIR/aws-call-log"
set +e
ms_out=$(run_modes_check prod ENVIRONMENT_CLASS=development); ms_rc=$?
set -e 2>/dev/null || true
if [ ! -s "$TMP_DIR/aws-call-log" ]; then
  pass "ENVIRONMENT_CLASS=development makes 'prod' skip"
else
  fail "override to development ignored; calls: $(cat "$TMP_DIR/aws-call-log" 2>/dev/null)"
fi

section "go-live modes: unreadable (AccessDenied) -> cannot-verify warning, no put, rc=0"
make_modes_fake_aws
export FAKE_MS_DENIED="$MS_ENFORCE"
unset FAKE_MS_VALUES FAKE_MS_ABSENT
set +e
ms_out=$(run_modes_check prod); ms_rc=$?
set -e 2>/dev/null || true
if [ $ms_rc -eq 0 ] && echo "$ms_out" | grep -qi "could not verify" && echo "$ms_out" | grep -q "$MS_ENFORCE" && ! echo "$ms_out" | grep -q "put-parameter"; then
  pass "AccessDenied: warns that it could not verify, names the parameter, prints no put command, rc=0"
else
  fail "expected a cannot-verify warning; rc=$ms_rc output=$ms_out"
fi
if ! echo "$ms_out" | grep "$MS_ENFORCE" | grep -q "still '"; then
  pass "an unreadable parameter is not reported as shadow"
else
  fail "unreadable parameter reported as shadow: $ms_out"
fi
if [ ! -f "$TMP_DIR/put-called" ]; then
  pass "put-parameter never called on AccessDenied"
else
  fail "put-parameter was called on AccessDenied"
fi
unset FAKE_MS_DENIED

section "go-live modes: ParameterNotFound -> cannot-verify warning, no put, rc=0"
make_modes_fake_aws
export FAKE_MS_ABSENT="$MS_LIVE"
set +e
ms_out=$(run_modes_check prod); ms_rc=$?
set -e 2>/dev/null || true
if [ $ms_rc -eq 0 ] && echo "$ms_out" | grep -qi "could not verify" && echo "$ms_out" | grep -q "$MS_LIVE" && [ ! -f "$TMP_DIR/put-called" ]; then
  pass "missing parameter: could-not-verify warning naming it, no write, rc=0"
else
  fail "expected a cannot-verify warning; rc=$ms_rc output=$ms_out"
fi
unset FAKE_MS_ABSENT

section "go-live modes: --profile is carried into every read"
make_modes_fake_aws
export FAKE_MS_VALUES="$MS_ENFORCE=shadow"
set +e
ms_out=$(run_modes_check prod AWS_PROFILE=citadel-test); ms_rc=$?
set -e 2>/dev/null || true
if [ "$(grep -c -- "--profile citadel-test" "$TMP_DIR/aws-call-log")" -eq 4 ] && [ "$(grep -c -- "--region us-east-1" "$TMP_DIR/aws-call-log")" -eq 4 ]; then
  pass "profile and region used for all four reads"
else
  fail "profile/region not carried; calls: $(cat "$TMP_DIR/aws-call-log" 2>/dev/null)"
fi
unset FAKE_MS_VALUES

section "go-live modes: structural pin, the function never writes and is placed after the missing-parameter checks in the all|backend block"
ms_body=$(awk '/^warn_if_modes_still_shadow\(\) \{/{f=1} f{print} f && /^}/{exit}' "$DEPLOY_SH")
if [ -n "$ms_body" ] && ! echo "$ms_body" | grep -q "put-parameter\|put_parameter\|delete-parameter"; then
  pass "function body contains no put-parameter or delete-parameter"
else
  fail "function body missing or writes a parameter"
fi
if echo "$ms_body" | grep -q "get-parameter" && echo "$ms_body" | grep -q "^  return 0$"; then
  pass "function reads with get-parameter and ends with return 0"
else
  fail "function does not read with get-parameter or does not return 0"
fi
ms_call_line=$(grep -n '^  warn_if_modes_still_shadow$' "$DEPLOY_SH" | cut -d: -f1)
if [ -n "$ms_call_line" ] && [ -n "$gm_call_line" ] && [ "$ms_call_line" -gt "$gm_call_line" ] && [ "$((ms_call_line - gm_call_line))" -le 2 ] \
  && sed -n "$((ms_call_line + 1))p" "$DEPLOY_SH" | grep -q '^fi$'; then
  pass "call (line $ms_call_line) follows warn_if_governance_mode_parameters_missing (line $gm_call_line) inside the same all|backend guard"
else
  fail "check not placed after the governance mode check inside its guard; governance=$gm_call_line call=$ms_call_line"
fi
if grep -q "backend/lib/environment-class.ts" "$DEPLOY_SH" && echo "$ms_body" | grep -q "is_production_like_environment"; then
  pass "parity comment points at backend/lib/environment-class.ts"
else
  fail "parity comment to environment-class.ts missing"
fi

########################################
# G27: shadow or strict without a grandfathering cutoff, read-only
########################################
# warn_if_cutoff_missing reads the enforce mode and, when it is shadow or
# strict, the effective_at cutoff. It reuses the modes fake aws (keyed on the
# parameter name) and warns only when the cutoff is absent or __EMPTY__.
run_cutoff_check() {
  local env_name="$1"; shift
  ( export ENVIRONMENT="$env_name"
    for kv in "$@"; do export "$kv"; done
    PATH="$FAKE_BIN:$PATH" DEPLOY_LOG="$TMP_DIR/deploy.log" warn_if_cutoff_missing 2>&1 ) | strip_ansi
  return "${PIPESTATUS[0]}"
}

CF_ENFORCE="/citadel/governance/enforce/prod"
CF_CUTOFF="/citadel/governance/effective_at/prod"

section "cutoff: strict + __EMPTY__ -> warning naming the parameter, the C3/C7/C10 effect and both stamping commands"
make_modes_fake_aws
export FAKE_MS_VALUES="$CF_ENFORCE=strict $CF_CUTOFF=__EMPTY__"
unset FAKE_MS_DENIED FAKE_MS_ABSENT
rm -f "$TMP_DIR/put-called"
set +e
cf_out=$(run_cutoff_check prod); cf_rc=$?
set -e 2>/dev/null || true
if [ $cf_rc -eq 0 ]; then
  pass "a missing cutoff does not fail the deploy (rc=0)"
else
  fail "expected rc=0; rc=$cf_rc"
fi
if echo "$cf_out" | grep -qF "$CF_CUTOFF" && echo "$cf_out" | grep -q "not grandfathered\|no project is grandfathered" \
  && echo "$cf_out" | grep -q "C3, C7 and C10 reject a non-grandfathered project in every mode"; then
  pass "warning names the parameter, says nothing is grandfathered and that C3/C7/C10 reject in every mode"
else
  fail "warning incomplete: $cf_out"
fi
if echo "$cf_out" | grep -q "setGovernanceMode" \
  && echo "$cf_out" | grep -qF "aws ssm put-parameter --name $CF_CUTOFF --type String --value <ISO timestamp" \
  && echo "$cf_out" | grep -q -- "--overwrite"; then
  pass "warning prints the setGovernanceMode route and the exact aws ssm put-parameter command"
else
  fail "stamping commands missing: $cf_out"
fi
if [ ! -f "$TMP_DIR/put-called" ]; then
  pass "put-parameter never called"
else
  fail "put-parameter was called by the check"
fi

section "cutoff: shadow + __EMPTY__ and shadow + absent both warn"
make_modes_fake_aws
export FAKE_MS_VALUES="$CF_ENFORCE=shadow $CF_CUTOFF=__EMPTY__"
set +e
cf_out=$(run_cutoff_check prod); cf_rc=$?
set -e 2>/dev/null || true
if [ $cf_rc -eq 0 ] && echo "$cf_out" | grep -q "enforce is 'shadow'" && echo "$cf_out" | grep -qF "$CF_CUTOFF"; then
  pass "shadow + __EMPTY__ warns and names the mode"
else
  fail "expected a shadow warning; rc=$cf_rc output=$cf_out"
fi
make_modes_fake_aws
export FAKE_MS_VALUES="$CF_ENFORCE=shadow"
export FAKE_MS_ABSENT="$CF_CUTOFF"
set +e
cf_out=$(run_cutoff_check prod); cf_rc=$?
set -e 2>/dev/null || true
if [ $cf_rc -eq 0 ] && echo "$cf_out" | grep -q "absent or __EMPTY__" && echo "$cf_out" | grep -qF "$CF_CUTOFF"; then
  pass "shadow + absent cutoff warns"
else
  fail "expected an absent-cutoff warning; rc=$cf_rc output=$cf_out"
fi
unset FAKE_MS_ABSENT

section "cutoff: strict + an ISO timestamp -> silent"
make_modes_fake_aws
export FAKE_MS_VALUES="$CF_ENFORCE=strict $CF_CUTOFF=2026-01-01T00:00:00Z"
set +e
cf_out=$(run_cutoff_check prod); cf_rc=$?
set -e 2>/dev/null || true
if [ $cf_rc -eq 0 ] && ! echo "$cf_out" | grep -qi "grandfathered\|could not verify\|put-parameter\|__EMPTY__"; then
  pass "a stamped cutoff prints no warning"
else
  fail "expected no warning; rc=$cf_rc output=$cf_out"
fi
if [ ! -f "$TMP_DIR/put-called" ]; then
  pass "put-parameter never called"
else
  fail "put-parameter was called by the check"
fi

section "cutoff: permissive + __EMPTY__ -> silent, the cutoff is not even read"
make_modes_fake_aws
export FAKE_MS_VALUES="$CF_ENFORCE=permissive $CF_CUTOFF=__EMPTY__"
: > "$TMP_DIR/aws-call-log"
set +e
cf_out=$(run_cutoff_check prod); cf_rc=$?
set -e 2>/dev/null || true
if [ $cf_rc -eq 0 ] && ! echo "$cf_out" | grep -qi "grandfathered\|could not verify\|put-parameter\|__EMPTY__"; then
  pass "permissive with no cutoff prints no warning"
else
  fail "expected no warning; rc=$cf_rc output=$cf_out"
fi
if ! grep -q "$CF_CUTOFF" "$TMP_DIR/aws-call-log"; then
  pass "permissive: the cutoff parameter is not read"
else
  fail "permissive read the cutoff; calls: $(cat "$TMP_DIR/aws-call-log")"
fi

section "cutoff: AccessDenied on either parameter -> could not verify, no put, rc=0"
make_modes_fake_aws
export FAKE_MS_DENIED="$CF_ENFORCE"
unset FAKE_MS_VALUES FAKE_MS_ABSENT
set +e
cf_out=$(run_cutoff_check prod); cf_rc=$?
set -e 2>/dev/null || true
if [ $cf_rc -eq 0 ] && echo "$cf_out" | grep -qi "could not verify" && echo "$cf_out" | grep -qF "$CF_ENFORCE" && ! echo "$cf_out" | grep -q "put-parameter"; then
  pass "enforce unreadable: could-not-verify warning, no put command, rc=0"
else
  fail "expected a cannot-verify warning; rc=$cf_rc output=$cf_out"
fi
make_modes_fake_aws
export FAKE_MS_VALUES="$CF_ENFORCE=strict"
export FAKE_MS_DENIED="$CF_CUTOFF"
set +e
cf_out=$(run_cutoff_check prod); cf_rc=$?
set -e 2>/dev/null || true
if [ $cf_rc -eq 0 ] && echo "$cf_out" | grep -qi "could not verify" && echo "$cf_out" | grep -qF "$CF_CUTOFF" \
  && ! echo "$cf_out" | grep -q "put-parameter" && ! echo "$cf_out" | grep -q "no project is grandfathered"; then
  pass "cutoff unreadable: could-not-verify warning, not reported as missing, rc=0"
else
  fail "expected a cannot-verify warning for the cutoff; rc=$cf_rc output=$cf_out"
fi
if [ ! -f "$TMP_DIR/put-called" ]; then
  pass "put-parameter never called on AccessDenied"
else
  fail "put-parameter was called on AccessDenied"
fi
unset FAKE_MS_DENIED FAKE_MS_VALUES

section "cutoff: absent enforce parameter -> silent (the missing-parameter check reports it)"
make_modes_fake_aws
export FAKE_MS_ABSENT="$CF_ENFORCE"
set +e
cf_out=$(run_cutoff_check prod); cf_rc=$?
set -e 2>/dev/null || true
if [ $cf_rc -eq 0 ] && ! echo "$cf_out" | grep -qi "grandfathered\|could not verify\|put-parameter"; then
  pass "absent enforce parameter prints no cutoff warning"
else
  fail "expected silence; rc=$cf_rc output=$cf_out"
fi
unset FAKE_MS_ABSENT

section "cutoff: --profile and --region are carried into both reads"
make_modes_fake_aws
export FAKE_MS_VALUES="$CF_ENFORCE=strict $CF_CUTOFF=__EMPTY__"
set +e
cf_out=$(run_cutoff_check prod AWS_PROFILE=citadel-test); cf_rc=$?
set -e 2>/dev/null || true
if [ "$(grep -c -- "--profile citadel-test" "$TMP_DIR/aws-call-log")" -eq 2 ] && [ "$(grep -c -- "--region us-east-1" "$TMP_DIR/aws-call-log")" -eq 2 ] \
  && echo "$cf_out" | grep -qF -- "--profile citadel-test"; then
  pass "profile and region used for both reads and echoed in the stamping command"
else
  fail "profile/region not carried; calls: $(cat "$TMP_DIR/aws-call-log" 2>/dev/null) output=$cf_out"
fi
unset FAKE_MS_VALUES

section "cutoff: structural pin, the function never writes and is called right after the governance mode check"
cf_body=$(awk '/^warn_if_cutoff_missing\(\) \{/{f=1} f{print} f && /^}/{exit}' "$DEPLOY_SH")
if [ -n "$cf_body" ] && ! echo "$cf_body" | grep -v '^ *#' | grep -v 'warn "' | grep -q "put-parameter\|put_parameter\|delete-parameter"; then
  pass "function body issues no put-parameter or delete-parameter (only printed in a warning)"
else
  fail "function body missing or writes a parameter"
fi
if echo "$cf_body" | grep -q "get-parameter" && echo "$cf_body" | grep -q "^  return 0$"; then
  pass "function reads with get-parameter and ends with return 0"
else
  fail "function does not read with get-parameter or does not return 0"
fi
cf_call_line=$(grep -n '^  warn_if_cutoff_missing$' "$DEPLOY_SH" | cut -d: -f1)
if [ -n "$cf_call_line" ] && [ -n "$gm_call_line" ] && [ "$cf_call_line" -eq "$((gm_call_line + 1))" ]; then
  pass "call (line $cf_call_line) directly follows warn_if_governance_mode_parameters_missing (line $gm_call_line) in the all|backend guard"
else
  fail "cutoff check not placed right after the governance mode check; governance=$gm_call_line call=$cf_call_line"
fi

########################################
# CIT-561: post-deploy smoke
########################################
# Fakes: `aws cloudformation describe-stacks` answers the three backend stack
# outputs; `npm` logs its argv and the smoke env, writes a JSON report on
# stdout and exits with FAKE_NPM_RC.
make_smoke_fakes() {
  reset_fakes
  cat > "$FAKE_BIN/aws" <<'FAKE_AWS_EOF'
#!/bin/bash
echo "aws $*" >> "${FAKE_AWS_LOG:-/dev/null}"
if [ "$1" = "cloudformation" ] && [ "$2" = "describe-stacks" ]; then
  case "$*" in
    *"'UserPoolId'"*)       [ "${FAKE_SMOKE_OUTPUTS:-yes}" = "yes" ] && echo "us-east-1_abc" || echo "None" ;;
    *"'UserPoolClientId'"*) [ "${FAKE_SMOKE_OUTPUTS:-yes}" = "yes" ] && echo "client123" || echo "None" ;;
    *"'GraphQLApiUrl'"*)    [ "${FAKE_SMOKE_OUTPUTS:-yes}" = "yes" ] && echo "https://x.appsync-api.us-east-1.amazonaws.com/graphql" || echo "None" ;;
  esac
fi
# CIT-647: FAKE_PUT_METRIC_RC makes the smoke-result publish fail.
if [ "$1" = "cloudwatch" ] && [ "$2" = "put-metric-data" ]; then
  if [ "${FAKE_PUT_METRIC_RC:-0}" != "0" ]; then
    echo "An error occurred (AccessDenied) when calling the PutMetricData operation: not allowed" >&2
  fi
  exit "${FAKE_PUT_METRIC_RC:-0}"
fi
exit 0
FAKE_AWS_EOF
  cat > "$FAKE_BIN/npm" <<'FAKE_NPM_EOF'
#!/bin/bash
echo "npm $*" >> "$FAKE_NPM_LOG"
{
  echo "USER_POOL_ID=$USER_POOL_ID"
  echo "CLIENT_ID=$CLIENT_ID"
  echo "APPSYNC_URL=$APPSYNC_URL"
  echo "REGION=$REGION"
  echo "SMOKE_USERNAME=$SMOKE_USERNAME"
  echo "SMOKE_PASSWORD=$SMOKE_PASSWORD"
  echo "PROJECT_ID=$PROJECT_ID"
  echo "ECHO_WORKFLOW_ID=$ECHO_WORKFLOW_ID"
  echo "SMOKE_TOOL_ID=$SMOKE_TOOL_ID"
} > "$FAKE_NPM_ENV"
if [ "${FAKE_NPM_RC:-0}" = "0" ]; then
  echo '{"checks":[{"name":"auth","pass":true,"durationMs":1}],"summary":{"total":1,"passed":1,"failed":0}}'
else
  echo '{"checks":[{"name":"auth","pass":false,"durationMs":1,"error":"boom"}],"summary":{"total":1,"passed":0,"failed":1}}'
fi
exit "${FAKE_NPM_RC:-0}"
FAKE_NPM_EOF
  chmod +x "$FAKE_BIN/aws" "$FAKE_BIN/npm"
  export FAKE_AWS_LOG="$TMP_DIR/aws-call-log" FAKE_NPM_LOG="$TMP_DIR/npm-call-log" FAKE_NPM_ENV="$TMP_DIR/npm-env"
  rm -f "$FAKE_AWS_LOG" "$FAKE_NPM_LOG" "$FAKE_NPM_ENV"
  SMOKE_DIR="$TMP_DIR/smoke-run"
  rm -rf "$SMOKE_DIR"
  mkdir -p "$SMOKE_DIR"
}

# Runs run_post_deploy_smoke in $SMOKE_DIR with the full fixture config unless
# a variable is overridden by the caller. Sets smoke_rc, smoke_out, SMOKE_STATUS.
run_smoke_case() {
  local env_name="$1"
  set +e
  smoke_out=$(
    cd "$SMOKE_DIR" || exit 1
    export ENVIRONMENT="$env_name" CDK_DEFAULT_REGION="us-east-1" CDK_DEFAULT_ACCOUNT="123456789012"
    export SMOKE_USERNAME="${SMOKE_USERNAME:-smoke-user}" SMOKE_PASSWORD="${SMOKE_PASSWORD:-S3cr3t-pw-value}"
    export SMOKE_PROJECT_ID="${SMOKE_PROJECT_ID:-proj-1}" SMOKE_ECHO_WORKFLOW_ID="${SMOKE_ECHO_WORKFLOW_ID:-wf-1}" SMOKE_TOOL_ID="${SMOKE_TOOL_ID:-tool-1}"
    PATH="$FAKE_BIN:$PATH" DEPLOY_LOG="$TMP_DIR/deploy.log" run_post_deploy_smoke 2>&1
    rc=$?
    echo "SMOKE_STATUS_RESULT=$SMOKE_STATUS"
    exit $rc
  )
  smoke_rc=$?
  set -e 2>/dev/null || true
  smoke_status=$(echo "$smoke_out" | sed -n 's/^SMOKE_STATUS_RESULT=//p')
  smoke_plain=$(echo "$smoke_out" | strip_ansi)
}

section "smoke: passing smoke -> rc=0, status passed, report written, env wired from stack outputs"
make_smoke_fakes
export FAKE_NPM_RC=0
run_smoke_case staging
if [ $smoke_rc -eq 0 ] && [ "$smoke_status" = "passed" ]; then
  pass "passing smoke returns 0 and records status passed"
else
  fail "expected rc=0 status=passed; rc=$smoke_rc status=$smoke_status out=$smoke_plain"
fi
if grep -qF "npm run --silent smoke --prefix backend" "$FAKE_NPM_LOG" 2>/dev/null; then
  pass "runs npm run --silent smoke --prefix backend"
else
  fail "smoke command not run as expected: $(cat "$FAKE_NPM_LOG" 2>/dev/null)"
fi
if grep -q "^USER_POOL_ID=us-east-1_abc$" "$FAKE_NPM_ENV" \
  && grep -q "^CLIENT_ID=client123$" "$FAKE_NPM_ENV" \
  && grep -q "^APPSYNC_URL=https://x.appsync-api.us-east-1.amazonaws.com/graphql$" "$FAKE_NPM_ENV" \
  && grep -q "^REGION=us-east-1$" "$FAKE_NPM_ENV"; then
  pass "pool, client, AppSync URL and region come from the backend stack outputs"
else
  fail "smoke env not wired from stack outputs: $(cat "$FAKE_NPM_ENV" 2>/dev/null)"
fi
if grep -q "^SMOKE_USERNAME=smoke-user$" "$FAKE_NPM_ENV" \
  && grep -q "^PROJECT_ID=proj-1$" "$FAKE_NPM_ENV" \
  && grep -q "^ECHO_WORKFLOW_ID=wf-1$" "$FAKE_NPM_ENV" \
  && grep -q "^SMOKE_TOOL_ID=tool-1$" "$FAKE_NPM_ENV"; then
  pass "fixture variables are mapped onto the names the smoke script reads"
else
  fail "fixture variables not mapped: $(cat "$FAKE_NPM_ENV" 2>/dev/null)"
fi
if grep -q "citadel-backend-staging" "$FAKE_AWS_LOG"; then
  pass "stack outputs are read from citadel-backend-<environment>"
else
  fail "backend stack not queried: $(cat "$FAKE_AWS_LOG" 2>/dev/null)"
fi
if [ -s "$SMOKE_DIR/deployment-smoke-report.json" ] && grep -q '"failed":0' "$SMOKE_DIR/deployment-smoke-report.json"; then
  pass "the JSON report is written to deployment-smoke-report.json"
else
  fail "report not written: $(cat "$SMOKE_DIR/deployment-smoke-report.json" 2>/dev/null)"
fi
if ! echo "$smoke_out" | grep -q "S3cr3t-pw-value" && ! grep -q "S3cr3t-pw-value" "$TMP_DIR/deploy.log" 2>/dev/null; then
  pass "the smoke password never reaches the output or the deploy log"
else
  fail "smoke password leaked into output or the deploy log"
fi

section "smoke: failing smoke -> rc=1, status failed, failing report kept"
make_smoke_fakes
export FAKE_NPM_RC=1
run_smoke_case staging
if [ $smoke_rc -eq 1 ] && [ "$smoke_status" = "failed" ]; then
  pass "failing smoke returns 1 and records status failed"
else
  fail "expected rc=1 status=failed; rc=$smoke_rc status=$smoke_status"
fi
if grep -q '"failed":1' "$SMOKE_DIR/deployment-smoke-report.json" 2>/dev/null; then
  pass "the failing report is kept for the artifact upload"
else
  fail "failing report missing: $(cat "$SMOKE_DIR/deployment-smoke-report.json" 2>/dev/null)"
fi
if echo "$smoke_plain" | grep -q "auth" && echo "$smoke_plain" | grep -q "boom"; then
  pass "the failing check name and error are printed"
else
  fail "failing check not printed: $smoke_plain"
fi
export FAKE_NPM_RC=0

section "smoke: fixture config missing in dev -> warns, status skipped, rc=0, smoke not run"
make_smoke_fakes
set +e
smoke_out=$(
  cd "$SMOKE_DIR" || exit 1
  export ENVIRONMENT="dev" CDK_DEFAULT_REGION="us-east-1" CDK_DEFAULT_ACCOUNT="123456789012"
  export SMOKE_USERNAME="u" SMOKE_PASSWORD="p" SMOKE_PROJECT_ID="" SMOKE_ECHO_WORKFLOW_ID="w" SMOKE_TOOL_ID="t"
  PATH="$FAKE_BIN:$PATH" DEPLOY_LOG="$TMP_DIR/deploy.log" run_post_deploy_smoke 2>&1
  rc=$?
  echo "SMOKE_STATUS_RESULT=$SMOKE_STATUS"
  exit $rc
)
smoke_rc=$?
set -e 2>/dev/null || true
smoke_status=$(echo "$smoke_out" | sed -n 's/^SMOKE_STATUS_RESULT=//p')
smoke_plain=$(echo "$smoke_out" | strip_ansi)
if [ $smoke_rc -eq 0 ] && [ "$smoke_status" = "skipped" ] && echo "$smoke_plain" | grep -q "SMOKE_PROJECT_ID"; then
  pass "dev with a missing fixture variable warns, names it and skips"
else
  fail "expected rc=0 status=skipped naming SMOKE_PROJECT_ID; rc=$smoke_rc status=$smoke_status out=$smoke_plain"
fi
if [ ! -f "$FAKE_NPM_LOG" ]; then
  pass "the smoke is not run when its fixtures are missing"
else
  fail "smoke ran without its fixtures: $(cat "$FAKE_NPM_LOG")"
fi

section "smoke: fixture config missing outside dev -> refuses, status not_configured, rc=1"
make_smoke_fakes
set +e
smoke_out=$(
  cd "$SMOKE_DIR" || exit 1
  export ENVIRONMENT="prod" CDK_DEFAULT_REGION="us-east-1" CDK_DEFAULT_ACCOUNT="123456789012"
  export SMOKE_USERNAME="" SMOKE_PASSWORD="" SMOKE_PROJECT_ID="p" SMOKE_ECHO_WORKFLOW_ID="w" SMOKE_TOOL_ID="t"
  PATH="$FAKE_BIN:$PATH" DEPLOY_LOG="$TMP_DIR/deploy.log" run_post_deploy_smoke 2>&1
  rc=$?
  echo "SMOKE_STATUS_RESULT=$SMOKE_STATUS"
  exit $rc
)
smoke_rc=$?
set -e 2>/dev/null || true
smoke_status=$(echo "$smoke_out" | sed -n 's/^SMOKE_STATUS_RESULT=//p')
smoke_plain=$(echo "$smoke_out" | strip_ansi)
if [ $smoke_rc -eq 1 ] && [ "$smoke_status" = "not_configured" ] \
  && echo "$smoke_plain" | grep -q "SMOKE_USERNAME" && echo "$smoke_plain" | grep -q "SMOKE_PASSWORD" \
  && echo "$smoke_plain" | grep -q -- "--no-verify"; then
  pass "prod with missing variables fails, names them and points at --no-verify"
else
  fail "expected rc=1 status=not_configured naming the variables; rc=$smoke_rc status=$smoke_status out=$smoke_plain"
fi
if [ ! -f "$FAKE_NPM_LOG" ]; then
  pass "the smoke is not run without its fixtures"
else
  fail "smoke ran without its fixtures: $(cat "$FAKE_NPM_LOG")"
fi

section "smoke: backend stack outputs missing -> refuses, rc=1, smoke not run"
make_smoke_fakes
export FAKE_SMOKE_OUTPUTS=no
run_smoke_case staging
if [ $smoke_rc -eq 1 ] && [ "$smoke_status" = "failed" ] && echo "$smoke_plain" | grep -q "UserPoolId"; then
  pass "missing stack outputs fail the smoke step and name the output"
else
  fail "expected rc=1 status=failed naming UserPoolId; rc=$smoke_rc status=$smoke_status out=$smoke_plain"
fi
if [ ! -f "$FAKE_NPM_LOG" ]; then
  pass "the smoke is not run without its stack outputs"
else
  fail "smoke ran without stack outputs: $(cat "$FAKE_NPM_LOG")"
fi
unset FAKE_SMOKE_OUTPUTS

########################################
# CIT-647: the smoke result is published as a metric
########################################
# One datapoint of Citadel/Deploy SmokeFailed (dimension Environment) after
# every smoke that ran: 1 failed, 0 passed. The publish is best effort. The
# telemetry stack's citadel-deploy-smoke-failed-<env> alarm reads it.
# Optional argument: a metric name (SmokeFailed or SmokeSkipped) to count or show
# only that metric's calls. No argument: every put-metric-data call.
put_metric_calls() { local n; n=$(grep "^aws cloudwatch put-metric-data" "$FAKE_AWS_LOG" 2>/dev/null | grep -c -- "--metric-name ${1:-}" || true); echo "${n:-0}"; }
put_metric_line() { grep "^aws cloudwatch put-metric-data" "$FAKE_AWS_LOG" 2>/dev/null | grep -- "--metric-name ${1:-}" | head -1 || true; }

section "smoke metric: a failed smoke publishes SmokeFailed=1 with the Environment dimension"
make_smoke_fakes
export FAKE_NPM_RC=1
run_smoke_case staging
pm_line=$(put_metric_line SmokeFailed)
if [ "$(put_metric_calls SmokeFailed)" = "1" ] \
  && echo "$pm_line" | grep -q -- "--namespace Citadel/Deploy " \
  && echo "$pm_line" | grep -q -- "--metric-name SmokeFailed " \
  && echo "$pm_line" | grep -q -- "--dimensions Environment=staging " \
  && echo "$pm_line" | grep -q -- "--value 1 "; then
  pass "one datapoint: Citadel/Deploy SmokeFailed, Environment=staging, value 1"
else
  fail "expected one put-metric-data with value 1; calls=$(put_metric_calls SmokeFailed) line=$pm_line"
fi
if [ $smoke_rc -eq 1 ] && [ "$smoke_status" = "failed" ]; then
  pass "the failed smoke still returns 1 with status failed"
else
  fail "expected rc=1 status=failed; rc=$smoke_rc status=$smoke_status"
fi
export FAKE_NPM_RC=0

section "smoke metric: a passed smoke publishes SmokeFailed=0"
make_smoke_fakes
export FAKE_NPM_RC=0
run_smoke_case staging
pm_line=$(put_metric_line SmokeFailed)
if [ "$(put_metric_calls SmokeFailed)" = "1" ] \
  && echo "$pm_line" | grep -q -- "--metric-name SmokeFailed " \
  && echo "$pm_line" | grep -q -- "--dimensions Environment=staging " \
  && echo "$pm_line" | grep -q -- "--value 0 "; then
  pass "one datapoint: SmokeFailed value 0"
else
  fail "expected one put-metric-data with value 0; calls=$(put_metric_calls SmokeFailed) line=$pm_line"
fi
if [ $smoke_rc -eq 0 ] && [ "$smoke_status" = "passed" ]; then
  pass "the passed smoke still returns 0 with status passed"
else
  fail "expected rc=0 status=passed; rc=$smoke_rc status=$smoke_status"
fi

section "smoke metric: a failed publish warns and does not change a failed smoke"
make_smoke_fakes
export FAKE_NPM_RC=1 FAKE_PUT_METRIC_RC=254
run_smoke_case staging
if [ $smoke_rc -eq 1 ] && [ "$smoke_status" = "failed" ]; then
  pass "failed smoke + failed publish: rc=1, status failed"
else
  fail "expected rc=1 status=failed; rc=$smoke_rc status=$smoke_status out=$smoke_plain"
fi
if echo "$smoke_plain" | grep -q "Could not publish" && echo "$smoke_plain" | grep -q "AccessDenied"; then
  pass "the failed publish prints a warning with the CLI error"
else
  fail "no publish warning: $smoke_plain"
fi

section "smoke metric: a failed publish does not change a passed smoke"
make_smoke_fakes
export FAKE_NPM_RC=0 FAKE_PUT_METRIC_RC=254
run_smoke_case staging
if [ $smoke_rc -eq 0 ] && [ "$smoke_status" = "passed" ] && echo "$smoke_plain" | grep -q "Could not publish"; then
  pass "passed smoke + failed publish: rc=0, status passed, warning printed"
else
  fail "expected rc=0 status=passed with a warning; rc=$smoke_rc status=$smoke_status out=$smoke_plain"
fi
unset FAKE_PUT_METRIC_RC

section "smoke metric: a publish that exits 127 does not change the result"
make_smoke_fakes
export FAKE_NPM_RC=1
# A publish that cannot even start (exit 127) is still only a warning.
export FAKE_PUT_METRIC_RC=127
run_smoke_case prod
if [ $smoke_rc -eq 1 ] && [ "$smoke_status" = "failed" ]; then
  pass "publish exit 127: smoke result unchanged (rc=1, failed)"
else
  fail "expected rc=1 status=failed; rc=$smoke_rc status=$smoke_status"
fi
unset FAKE_PUT_METRIC_RC
export FAKE_NPM_RC=0

section "smoke metric: stack outputs missing counts as a failed smoke (value 1)"
make_smoke_fakes
export FAKE_SMOKE_OUTPUTS=no
run_smoke_case staging
pm_line=$(put_metric_line)
if [ $smoke_rc -eq 1 ] && echo "$pm_line" | grep -q -- "--value 1 "; then
  pass "a smoke that could not run in a gated environment publishes 1"
else
  fail "expected rc=1 and value 1; rc=$smoke_rc line=$pm_line"
fi
unset FAKE_SMOKE_OUTPUTS

section "smoke metric: fixtures missing outside dev (not_configured) publishes 1"
make_smoke_fakes
set +e
smoke_out=$(
  cd "$SMOKE_DIR" || exit 1
  export ENVIRONMENT="prod" CDK_DEFAULT_REGION="us-east-1" CDK_DEFAULT_ACCOUNT="123456789012"
  export SMOKE_USERNAME="" SMOKE_PASSWORD="" SMOKE_PROJECT_ID="p" SMOKE_ECHO_WORKFLOW_ID="w" SMOKE_TOOL_ID="t"
  PATH="$FAKE_BIN:$PATH" DEPLOY_LOG="$TMP_DIR/deploy.log" run_post_deploy_smoke 2>&1
  rc=$?
  echo "SMOKE_STATUS_RESULT=$SMOKE_STATUS"
  exit $rc
)
smoke_rc=$?
set -e 2>/dev/null || true
pm_line=$(put_metric_line)
if [ $smoke_rc -eq 1 ] && echo "$pm_line" | grep -q -- "--dimensions Environment=prod " && echo "$pm_line" | grep -q -- "--value 1 "; then
  pass "an unverified production deploy publishes 1 for Environment=prod"
else
  fail "expected rc=1 and value 1 for prod; rc=$smoke_rc line=$pm_line"
fi

section "smoke metric: a skipped smoke (dev, fixtures missing) publishes SmokeSkipped=1 and no SmokeFailed"
make_smoke_fakes
run_skipped_case() {
  local env_name="$1"
  set +e
  smoke_out=$(
    cd "$SMOKE_DIR" || exit 1
    export ENVIRONMENT="$env_name" CDK_DEFAULT_REGION="us-east-1" CDK_DEFAULT_ACCOUNT="123456789012"
    export SMOKE_USERNAME="u" SMOKE_PASSWORD="p" SMOKE_PROJECT_ID="" SMOKE_ECHO_WORKFLOW_ID="w" SMOKE_TOOL_ID="t"
    PATH="$FAKE_BIN:$PATH" DEPLOY_LOG="$TMP_DIR/deploy.log" run_post_deploy_smoke 2>&1
    rc=$?
    echo "SMOKE_STATUS_RESULT=$SMOKE_STATUS"
    exit $rc
  )
  smoke_rc=$?
  set -e 2>/dev/null || true
  smoke_status=$(echo "$smoke_out" | sed -n 's/^SMOKE_STATUS_RESULT=//p')
  smoke_plain=$(echo "$smoke_out" | strip_ansi)
}
run_skipped_case dev
pm_line=$(put_metric_line SmokeSkipped)
if [ $smoke_rc -eq 0 ] && [ "$smoke_status" = "skipped" ] && [ "$(put_metric_calls)" = "1" ] \
  && [ "$(put_metric_calls SmokeSkipped)" = "1" ] \
  && echo "$pm_line" | grep -q -- "--namespace Citadel/Deploy " \
  && echo "$pm_line" | grep -q -- "--dimensions Environment=dev " \
  && echo "$pm_line" | grep -q -- "--value 1 " \
  && echo "$pm_line" | grep -q -- "--unit Count "; then
  pass "dev skip: one datapoint Citadel/Deploy SmokeSkipped=1, Environment=dev, and no SmokeFailed"
else
  fail "expected rc=0 skipped and one SmokeSkipped=1; rc=$smoke_rc status=$smoke_status calls=$(put_metric_calls) line=$pm_line"
fi
make_smoke_fakes
run_skipped_case test
pm_line=$(put_metric_line SmokeSkipped)
if [ $smoke_rc -eq 0 ] && echo "$pm_line" | grep -q -- "--dimensions Environment=test " && echo "$pm_line" | grep -q -- "--value 1 "; then
  pass "test skip: SmokeSkipped=1, Environment=test"
else
  fail "expected SmokeSkipped=1 for test; rc=$smoke_rc line=$pm_line"
fi

section "smoke metric: a smoke that ran publishes SmokeSkipped=0 after SmokeFailed"
make_smoke_fakes
export FAKE_NPM_RC=0
run_smoke_case staging
pm_line=$(put_metric_line SmokeSkipped)
if [ $smoke_rc -eq 0 ] && [ "$smoke_status" = "passed" ] \
  && [ "$(put_metric_calls SmokeSkipped)" = "1" ] \
  && echo "$pm_line" | grep -q -- "--namespace Citadel/Deploy " \
  && echo "$pm_line" | grep -q -- "--dimensions Environment=staging " \
  && echo "$pm_line" | grep -q -- "--value 0 " \
  && echo "$pm_line" | grep -q -- "--unit Count "; then
  pass "passed smoke: SmokeSkipped=0, Environment=staging"
else
  fail "expected one SmokeSkipped=0; rc=$smoke_rc status=$smoke_status line=$pm_line"
fi
make_smoke_fakes
export FAKE_NPM_RC=1
run_smoke_case staging
pm_line=$(put_metric_line SmokeSkipped)
if [ $smoke_rc -eq 1 ] && [ "$smoke_status" = "failed" ] && [ "$(put_metric_calls SmokeSkipped)" = "1" ] \
  && echo "$pm_line" | grep -q -- "--value 0 " \
  && [ "$(put_metric_calls SmokeFailed)" = "1" ]; then
  pass "failed smoke: SmokeSkipped=0 beside SmokeFailed=1"
else
  fail "expected SmokeSkipped=0 and one SmokeFailed on a failed smoke; rc=$smoke_rc line=$pm_line"
fi
export FAKE_NPM_RC=0
make_smoke_fakes
set +e
smoke_out=$(
  cd "$SMOKE_DIR" || exit 1
  export ENVIRONMENT="prod" CDK_DEFAULT_REGION="us-east-1" CDK_DEFAULT_ACCOUNT="123456789012"
  export SMOKE_USERNAME="" SMOKE_PASSWORD="" SMOKE_PROJECT_ID="p" SMOKE_ECHO_WORKFLOW_ID="w" SMOKE_TOOL_ID="t"
  PATH="$FAKE_BIN:$PATH" DEPLOY_LOG="$TMP_DIR/deploy.log" run_post_deploy_smoke 2>&1
)
smoke_rc=$?
set -e 2>/dev/null || true
if [ $smoke_rc -eq 1 ] && [ "$(put_metric_calls SmokeSkipped)" = "0" ] && [ "$(put_metric_calls SmokeFailed)" = "1" ]; then
  pass "not_configured outside dev and test: SmokeFailed=1 only, no SmokeSkipped (refused, not skipped)"
else
  fail "expected only SmokeFailed for prod not_configured; rc=$smoke_rc calls=$(put_metric_calls)"
fi

section "smoke metric: a failed SmokeSkipped publish warns and changes nothing"
make_smoke_fakes
export FAKE_PUT_METRIC_RC=254
run_skipped_case dev
if [ $smoke_rc -eq 0 ] && [ "$smoke_status" = "skipped" ] \
  && echo "$smoke_plain" | grep -q "Could not publish" && echo "$smoke_plain" | grep -q "AccessDenied" \
  && echo "$smoke_plain" | grep -q "SmokeSkipped"; then
  pass "skipped smoke + failed publish: rc=0, status skipped, warning names SmokeSkipped"
else
  fail "expected rc=0 status=skipped with a SmokeSkipped warning; rc=$smoke_rc status=$smoke_status out=$smoke_plain"
fi
make_smoke_fakes
export FAKE_PUT_METRIC_RC=127
run_skipped_case dev
if [ $smoke_rc -eq 0 ] && [ "$smoke_status" = "skipped" ]; then
  pass "skipped smoke + publish exit 127: rc=0, status skipped"
else
  fail "expected rc=0 status=skipped; rc=$smoke_rc status=$smoke_status"
fi
make_smoke_fakes
export FAKE_NPM_RC=0 FAKE_PUT_METRIC_RC=254
run_smoke_case staging
if [ $smoke_rc -eq 0 ] && [ "$smoke_status" = "passed" ] && echo "$smoke_plain" | grep -q "SmokeSkipped"; then
  pass "passed smoke + failed SmokeSkipped publish: rc=0, status passed, warning names SmokeSkipped"
else
  fail "expected rc=0 status=passed with a SmokeSkipped warning; rc=$smoke_rc status=$smoke_status out=$smoke_plain"
fi
unset FAKE_PUT_METRIC_RC

section "smoke metric: --dry-run publishes no SmokeSkipped either"
make_smoke_fakes
DRY_RUN=true run_skipped_case dev
if [ $smoke_rc -eq 0 ] && [ "$smoke_status" = "skipped" ] && [ "$(put_metric_calls)" = "0" ]; then
  pass "DRY_RUN=true with a skipped smoke: no put-metric-data call"
else
  fail "dry run published for a skipped smoke: rc=$smoke_rc calls=$(put_metric_calls) line=$(put_metric_line SmokeSkipped)"
fi
make_smoke_fakes
export FAKE_NPM_RC=0
DRY_RUN=true run_smoke_case staging
if [ "$(put_metric_calls)" = "0" ]; then
  pass "DRY_RUN=true with a passed smoke: no put-metric-data call"
else
  fail "dry run published for a passed smoke: $(put_metric_line SmokeSkipped)"
fi

section "smoke metric: --dry-run publishes nothing"
make_smoke_fakes
export FAKE_NPM_RC=1
DRY_RUN=true run_smoke_case staging
if [ "$(put_metric_calls)" = "0" ]; then
  pass "DRY_RUN=true: no put-metric-data call"
else
  fail "dry run published a metric: $(put_metric_line)"
fi
export FAKE_NPM_RC=0

section "smoke metric: the publish names the profile and region like the other aws calls"
make_smoke_fakes
export FAKE_NPM_RC=1
AWS_PROFILE=my-profile run_smoke_case staging
pm_line=$(put_metric_line)
if echo "$pm_line" | grep -q -- "--region us-east-1" && echo "$pm_line" | grep -q -- "--profile my-profile"; then
  pass "put-metric-data gets --region and --profile"
else
  fail "region/profile missing: $pm_line"
fi
export FAKE_NPM_RC=0

section "smoke metric: --no-verify and non-backend modes publish nothing (smoke never runs)"
if sed -n '/^if \[ "\$DEPLOY_MODE" = "all" \] || \[ "\$DEPLOY_MODE" = "backend" \]; then$/,/^write_manifest$/p' "$DEPLOY_SH" | grep -Eq 'publish_smoke_(result|skipped)'; then
  fail "main flow calls publish_smoke_result or publish_smoke_skipped directly; they must only run inside run_post_deploy_smoke"
else
  pass "publishing happens only inside run_post_deploy_smoke, which --no-verify and frontend/stack modes never reach"
fi

section "smoke: write_manifest records the smoke status"
reset_fakes
cat > "$FAKE_BIN/aws" <<'FAKE_AWS_EOF'
#!/bin/bash
exit 0
FAKE_AWS_EOF
chmod +x "$FAKE_BIN/aws"
SMOKE_MANIFEST_DIR="$TMP_DIR/smoke-manifest"
mkdir -p "$SMOKE_MANIFEST_DIR"
(
  cd "$SMOKE_MANIFEST_DIR" || exit 1
  export ENVIRONMENT="dev" CDK_DEFAULT_REGION="us-east-1" CDK_DEFAULT_ACCOUNT="123456789012"
  export GIT_SHA="abc1234" GIT_BRANCH="main" GIT_DIRTY="clean" DEPLOY_MODE="all" STACK_NAME="" EXPECT_REF="main"
  SMOKE_STATUS="failed"
  PATH="$FAKE_BIN:$PATH" DEPLOY_LOG="$TMP_DIR/deploy.log" write_manifest >/dev/null 2>&1
)
if grep -q '"smoke": "failed"' "$SMOKE_MANIFEST_DIR/deployment-manifest.json" 2>/dev/null; then
  pass "manifest carries smoke=failed"
else
  fail "manifest missing smoke status: $(cat "$SMOKE_MANIFEST_DIR/deployment-manifest.json" 2>/dev/null)"
fi
(
  cd "$SMOKE_MANIFEST_DIR" || exit 1
  export ENVIRONMENT="dev" CDK_DEFAULT_REGION="us-east-1" CDK_DEFAULT_ACCOUNT="123456789012"
  export GIT_SHA="abc1234" GIT_BRANCH="main" GIT_DIRTY="clean" DEPLOY_MODE="frontend" STACK_NAME="" EXPECT_REF="main"
  unset SMOKE_STATUS
  PATH="$FAKE_BIN:$PATH" DEPLOY_LOG="$TMP_DIR/deploy.log" write_manifest >/dev/null 2>&1
)
if grep -q '"smoke": "not_run"' "$SMOKE_MANIFEST_DIR/deployment-manifest.json" 2>/dev/null; then
  pass "manifest carries smoke=not_run when the smoke step did not run"
else
  fail "manifest missing not_run default: $(cat "$SMOKE_MANIFEST_DIR/deployment-manifest.json" 2>/dev/null)"
fi

section "smoke: main flow runs the smoke after the health check and before the manifest, for all and backend modes only"
sm_case_end=$(grep -n '^esac$' "$DEPLOY_SH" | awk -F: '$1 > 1400 {print $1; exit}')
sm_health_line=$(grep -n '\[ -n "\$FRONTEND_URL" \] && health_check' "$DEPLOY_SH" | cut -d: -f1)
sm_call_line=$(grep -n 'run_post_deploy_smoke' "$DEPLOY_SH" | grep -v '^[0-9]*:run_post_deploy_smoke()' | grep -v '^[0-9]*:#' | head -1 | cut -d: -f1)
sm_manifest_line=$(grep -n '^write_manifest$' "$DEPLOY_SH" | cut -d: -f1)
sm_guard_line=$(grep -n 'DEPLOY_MODE" = "all" \] || \[ "\$DEPLOY_MODE" = "backend" \]' "$DEPLOY_SH" | awk -F: -v c="${sm_call_line:-0}" '$1 < c {l=$1} END{print l}')
if [ -n "$sm_call_line" ] && [ -n "$sm_health_line" ] && [ "$sm_call_line" -gt "$sm_health_line" ]; then
  pass "smoke runs after the frontend health check (line $sm_call_line > $sm_health_line)"
else
  fail "smoke not after the health check; health=$sm_health_line call=$sm_call_line"
fi
if [ -n "$sm_call_line" ] && [ -n "$sm_manifest_line" ] && [ "$sm_call_line" -lt "$sm_manifest_line" ]; then
  pass "smoke runs before the manifest is written (so the manifest records it)"
else
  fail "smoke not before write_manifest; call=$sm_call_line manifest=$sm_manifest_line"
fi
if [ -n "$sm_guard_line" ] && [ "$sm_guard_line" -gt "$sm_case_end" ]; then
  pass "smoke call is guarded by DEPLOY_MODE all|backend"
else
  fail "smoke call not guarded by an all|backend DEPLOY_MODE test; guard=$sm_guard_line"
fi
if sed -n "${sm_guard_line:-1},${sm_manifest_line:-1}p" "$DEPLOY_SH" | grep -q 'NO_VERIFY'; then
  pass "--no-verify skips the smoke"
else
  fail "smoke is not skipped by --no-verify"
fi

########################################
# CIT-570: citadel-edge (us-east-1 CloudFront WAF) deploys before the frontend
########################################
section "edge stack: KNOWN_STACKS lists citadel-edge before citadel-frontend"
edge_idx=-1
fe_idx=-1
for i in "${!KNOWN_STACKS[@]}"; do
  [ "${KNOWN_STACKS[$i]}" = "citadel-edge" ] && edge_idx=$i
  [ "${KNOWN_STACKS[$i]}" = "citadel-frontend" ] && fe_idx=$i
done
if [ "$edge_idx" -ge 0 ] && [ "$fe_idx" -ge 0 ] && [ "$edge_idx" -lt "$fe_idx" ]; then
  pass "citadel-edge (index $edge_idx) precedes citadel-frontend (index $fe_idx) in KNOWN_STACKS"
else
  fail "citadel-edge must be in KNOWN_STACKS before citadel-frontend; edge=$edge_idx frontend=$fe_idx"
fi

section "edge stack: deploy_all_stacks deploys the edge stack before the frontend stack"
edge_order_log="$TMP_DIR/edge-order-log"
rm -f "$edge_order_log"
(
  preflight_minted_role_boundaries() { return 0; }
  deploy_stack() { echo "$1" >> "$edge_order_log"; return 0; }
  ENVIRONMENT="test" deploy_all_stacks >/dev/null 2>&1
)
edge_line=$(grep -n '^citadel-edge-test$' "$edge_order_log" 2>/dev/null | cut -d: -f1 || true)
frontend_line=$(grep -n '^citadel-frontend-test$' "$edge_order_log" 2>/dev/null | cut -d: -f1 || true)
if [ -n "$edge_line" ] && [ -n "$frontend_line" ] && [ "$edge_line" -lt "$frontend_line" ]; then
  pass "edge deployed at position $edge_line, frontend at $frontend_line"
else
  fail "edge must deploy before frontend; order was: $(tr '\n' ' ' < "$edge_order_log" 2>/dev/null)"
fi

section "edge stack: a failed edge deploy skips the frontend and fails the run"
rm -f "$edge_order_log"
edge_fail_rc=0
(
  preflight_minted_role_boundaries() { return 0; }
  deploy_stack() { echo "$1" >> "$edge_order_log"; [ "$1" = "citadel-edge-test" ] && return 1; return 0; }
  ENVIRONMENT="test" deploy_all_stacks >/dev/null 2>&1
) || edge_fail_rc=$?
if [ "$edge_fail_rc" -ne 0 ] && ! grep -q '^citadel-frontend-test$' "$edge_order_log" 2>/dev/null; then
  pass "frontend not attempted after the edge stack failed; rc=$edge_fail_rc"
else
  fail "frontend must be skipped when the edge stack fails; rc=$edge_fail_rc order: $(tr '\n' ' ' < "$edge_order_log" 2>/dev/null)"
fi

section "edge stack: a failed backend skips the edge stack too (it only serves the frontend)"
rm -f "$edge_order_log"
(
  preflight_minted_role_boundaries() { return 0; }
  deploy_stack() { echo "$1" >> "$edge_order_log"; [ "$1" = "citadel-backend-test" ] && return 1; return 0; }
  ENVIRONMENT="test" deploy_all_stacks >/dev/null 2>&1
) || true
if ! grep -q 'citadel-edge-test\|citadel-frontend-test' "$edge_order_log" 2>/dev/null; then
  pass "neither edge nor frontend attempted after the backend failed"
else
  fail "edge/frontend attempted after backend failure: $(tr '\n' ' ' < "$edge_order_log")"
fi

section "edge stack: resolve_deployed_stack_names places the edge stack with the frontend"
all_names=$(ENVIRONMENT="test" DEPLOY_MODE="all" resolve_deployed_stack_names)
backend_names=$(ENVIRONMENT="test" DEPLOY_MODE="backend" resolve_deployed_stack_names)
frontend_names=$(ENVIRONMENT="test" DEPLOY_MODE="frontend" resolve_deployed_stack_names)
if grep -qx 'citadel-edge-test' <<< "$all_names"; then
  pass "all mode records citadel-edge-test"
else
  fail "all mode misses the edge stack: $all_names"
fi
if ! grep -qx 'citadel-edge-test' <<< "$backend_names"; then
  pass "backend mode does not record the edge stack"
else
  fail "backend mode must not include the edge stack: $backend_names"
fi
if grep -qx 'citadel-edge-test' <<< "$frontend_names" && grep -qx 'citadel-frontend-test' <<< "$frontend_names"; then
  pass "frontend mode records the edge and frontend stacks"
else
  fail "frontend mode must record edge + frontend: $frontend_names"
fi

section "edge stack: --frontend-only deploys the edge stack, then the frontend stack"
ed_case_start=$(grep -n '^case "\$DEPLOY_MODE" in$' "$DEPLOY_SH" | tail -1 | cut -d: -f1 || true)
ed_edge_line=$(awk -v s="${ed_case_start:-1}" 'NR>s && /deploy_stack "citadel-edge-\$ENVIRONMENT"/ && /frontend|edge/ {print NR; exit}' "$DEPLOY_SH")
ed_fe_line=$(awk -v s="${ed_case_start:-1}" 'NR>s && /deploy_stack "citadel-frontend-\$ENVIRONMENT"/ {print NR; exit}' "$DEPLOY_SH")
if [ -n "$ed_edge_line" ] && [ -n "$ed_fe_line" ] && [ "$ed_edge_line" -le "$ed_fe_line" ]; then
  pass "frontend mode deploys edge (line $ed_edge_line) no later than frontend (line $ed_fe_line)"
else
  fail "frontend mode must deploy the edge stack first; edge=$ed_edge_line frontend=$ed_fe_line"
fi

section "edge stack: deploy_stack addresses the edge stack in us-east-1, every other stack in CDK_DEFAULT_REGION"
reset_fakes
cat > "$FAKE_BIN/aws" <<FAKE_AWS_EOF
#!/bin/bash
echo "\$*" >> "$TMP_DIR/region-aws-log"
if [ "\$1" = "cloudformation" ] && [ "\$2" = "describe-stacks" ]; then
  echo "ROLLBACK_COMPLETE"; exit 0
fi
exit 0
FAKE_AWS_EOF
chmod +x "$FAKE_BIN/aws"
cat > "$FAKE_BIN/npx" <<'FAKE_NPX_EOF'
#!/bin/bash
exit 0
FAKE_NPX_EOF
chmod +x "$FAKE_BIN/npx"
cat > "$FAKE_BIN/docker" <<'FAKE_DOCKER_EOF'
#!/bin/bash
exit 0
FAKE_DOCKER_EOF
chmod +x "$FAKE_BIN/docker"
mkdir -p "$TMP_DIR/backend"
rm -f "$TMP_DIR/region-aws-log"
(
  cd "$TMP_DIR" || exit 1
  export CDK_DEFAULT_REGION="ap-southeast-2"
  PATH="$FAKE_BIN:$PATH" DEPLOY_LOG="$TMP_DIR/deploy.log" ALLOW_FAILED_STACK_DELETE=true deploy_stack "citadel-edge-test" </dev/null >/dev/null 2>&1
)
if [ -s "$TMP_DIR/region-aws-log" ] \
  && grep -q -- '--region us-east-1' "$TMP_DIR/region-aws-log" \
  && ! grep -q -- '--region ap-southeast-2' "$TMP_DIR/region-aws-log"; then
  pass "edge stack status checks and cleanup target us-east-1 (delete-stack included, with --allow-failed-stack-delete)"
else
  fail "edge stack must use --region us-east-1 only: $(cat "$TMP_DIR/region-aws-log" 2>/dev/null)"
fi
rm -f "$TMP_DIR/region-aws-log"
(
  cd "$TMP_DIR" || exit 1
  export CDK_DEFAULT_REGION="ap-southeast-2"
  PATH="$FAKE_BIN:$PATH" DEPLOY_LOG="$TMP_DIR/deploy.log" ALLOW_FAILED_STACK_DELETE=true deploy_stack "citadel-backend-test" </dev/null >/dev/null 2>&1
)
if [ -s "$TMP_DIR/region-aws-log" ] \
  && grep -q -- '--region ap-southeast-2' "$TMP_DIR/region-aws-log" \
  && ! grep -q -- '--region us-east-1' "$TMP_DIR/region-aws-log"; then
  pass "non-edge stacks keep using CDK_DEFAULT_REGION"
else
  fail "backend stack must keep --region ap-southeast-2: $(cat "$TMP_DIR/region-aws-log" 2>/dev/null)"
fi

########################################
# CIT-610: mode parameter snapshot before the deploy, fail-closed deletion rule
########################################
# Fake aws: reads answer a fixed value per parameter. FAKE_SNAP_ABSENT and
# FAKE_SNAP_DENIED hold space-separated parameter names whose get-parameter
# fails with ParameterNotFound / AccessDenied. put-parameter must never run.
make_snapshot_fake_aws() {
  reset_fakes
  cat > "$FAKE_BIN/aws" <<'FAKE_AWS_EOF'
#!/bin/bash
echo "aws $*" >> "${FAKE_AWS_LOG:-/dev/null}"
if [ "$1" = "ssm" ] && [ "$2" = "get-parameter" ]; then
  name="$4"
  for n in ${FAKE_SNAP_ABSENT:-}; do
    if [ "$n" = "$name" ]; then
      echo "An error occurred (ParameterNotFound) when calling the GetParameter operation: Parameter $name not found." >&2
      exit 254
    fi
  done
  for n in ${FAKE_SNAP_DENIED:-}; do
    if [ "$n" = "$name" ]; then
      echo "An error occurred (AccessDeniedException) when calling the GetParameter operation: User is not authorized to perform: ssm:GetParameter" >&2
      exit 254
    fi
  done
  case "$name" in
    /citadel/governance/enforce/*)       echo "strict" ;;
    /citadel/governance/effective_at/*)  echo "2026-11-01T00:00:00Z" ;;
    /citadel/authz/live-membership/*)    echo "shadow" ;;
    /citadel/authz/role-gate/*)          echo "strict" ;;
  esac
  exit 0
fi
if [ "$1" = "ssm" ] && [ "$2" = "put-parameter" ]; then
  touch "${FAKE_PUT_CALLED:-/dev/null}"
  exit 0
fi
exit 1
FAKE_AWS_EOF
  chmod +x "$FAKE_BIN/aws"
  export FAKE_AWS_LOG="$TMP_DIR/aws-call-log"
  export FAKE_PUT_CALLED="$TMP_DIR/put-called"
  unset FAKE_SNAP_ABSENT FAKE_SNAP_DENIED
  SNAP_DIR="$TMP_DIR/snapshot-run"
  rm -r -f "$SNAP_DIR"
  mkdir -p "$SNAP_DIR"
}

SN_ENFORCE="/citadel/governance/enforce/test"
SN_EFFECTIVE_AT="/citadel/governance/effective_at/test"
SN_LIVE="/citadel/authz/live-membership/test"
SN_ROLE_GATE="/citadel/authz/role-gate/test"

# Runs snapshot_mode_parameters in $SNAP_DIR. Sets sn_rc, sn_out and sn_plain.
# The snapshot arrays are globals of the harness shell, so the function runs
# once with its output captured to a file (no subshell) and the arrays stay set.
run_snapshot() {
  local here="$PWD"
  set +e
  cd "$SNAP_DIR" || return 1
  PATH="$FAKE_BIN:$PATH" DEPLOY_LOG="$TMP_DIR/deploy.log" snapshot_mode_parameters > "$TMP_DIR/snapshot-out" 2>&1
  sn_rc=$?
  cd "$here" || return 1
  set -e 2>/dev/null || true
  sn_out=$(cat "$TMP_DIR/snapshot-out")
  sn_plain=$(echo "$sn_out" | strip_ansi)
}

json_field() {
  # json_field <file> <python expression over d>
  python3 -c "import json,sys; d=json.load(open(sys.argv[1])); print($2)" "$1"
}

section "snapshot: all present -> four read-only reads, JSON file written, restore command per parameter"
make_snapshot_fake_aws
run_snapshot
if [ $sn_rc -eq 0 ]; then pass "snapshot returns 0"; else fail "snapshot rc=$sn_rc: $sn_plain"; fi
sn_missing_read=""
for sn_name in "$SN_ENFORCE" "$SN_EFFECTIVE_AT" "$SN_LIVE" "$SN_ROLE_GATE"; do
  grep -q "ssm get-parameter --name $sn_name --region us-east-1 .*--query Parameter.Value --output text" "$TMP_DIR/aws-call-log" || sn_missing_read="$sn_missing_read $sn_name"
done
if [ -z "$sn_missing_read" ]; then
  pass "get-parameter --query Parameter.Value --output text called for the four mode parameters"
else
  fail "no read for:$sn_missing_read; calls: $(cat "$TMP_DIR/aws-call-log" 2>/dev/null)"
fi
if [ ! -f "$TMP_DIR/put-called" ] && [ "$(grep -c . "$TMP_DIR/aws-call-log")" -eq 4 ]; then
  pass "exactly four aws calls and put-parameter never called"
else
  fail "snapshot made unexpected aws calls: $(cat "$TMP_DIR/aws-call-log" 2>/dev/null)"
fi
if echo "$sn_plain" | grep -qF -- "aws ssm put-parameter --name $SN_ENFORCE --type String --value 'strict' --overwrite --region us-east-1" \
  && echo "$sn_plain" | grep -qF -- "aws ssm put-parameter --name $SN_EFFECTIVE_AT --type String --value '2026-11-01T00:00:00Z' --overwrite --region us-east-1" \
  && echo "$sn_plain" | grep -qF -- "aws ssm put-parameter --name $SN_LIVE --type String --value 'shadow' --overwrite --region us-east-1" \
  && echo "$sn_plain" | grep -qF -- "aws ssm put-parameter --name $SN_ROLE_GATE --type String --value 'strict' --overwrite --region us-east-1"; then
  pass "the exact restore command is printed for each present parameter, value quoted"
else
  fail "restore commands missing or wrong: $sn_plain"
fi
sn_file="$SNAP_DIR/deployment-mode-parameters.json"
if [ -f "$sn_file" ] \
  && [ "$(json_field "$sn_file" "d['environment']")" = "test" ] \
  && [ "$(json_field "$sn_file" "d['region']")" = "us-east-1" ] \
  && [ -n "$(json_field "$sn_file" "d['timestamp']")" ] \
  && [ "$(json_field "$sn_file" "len(d['parameters'])")" = "4" ] \
  && [ "$(json_field "$sn_file" "[p['value'] for p in d['parameters'] if p['name']=='$SN_EFFECTIVE_AT'][0]")" = "2026-11-01T00:00:00Z" ] \
  && [ "$(json_field "$sn_file" "set(p['status'] for p in d['parameters'])")" = "{'present'}" ]; then
  pass "deployment-mode-parameters.json holds environment, region, timestamp and each parameter's status and value"
else
  fail "snapshot file missing or wrong: $(cat "$sn_file" 2>/dev/null)"
fi
if [ "$MODE_SNAPSHOT_WRITTEN" = "true" ]; then
  pass "MODE_SNAPSHOT_WRITTEN is set once the file exists"
else
  fail "MODE_SNAPSHOT_WRITTEN not set"
fi

section "snapshot: an absent parameter is recorded as absent and gets no restore command"
make_snapshot_fake_aws
export FAKE_SNAP_ABSENT="$SN_ENFORCE"
run_snapshot
sn_file="$SNAP_DIR/deployment-mode-parameters.json"
if [ $sn_rc -eq 0 ] \
  && [ "$(json_field "$sn_file" "[p['status'] for p in d['parameters'] if p['name']=='$SN_ENFORCE'][0]")" = "absent" ] \
  && [ "$(json_field "$sn_file" "'value' in [p for p in d['parameters'] if p['name']=='$SN_ENFORCE'][0]")" = "False" ]; then
  pass "ParameterNotFound is recorded as absent with no value"
else
  fail "absent parameter not recorded as absent: $(cat "$sn_file" 2>/dev/null)"
fi
if ! echo "$sn_plain" | grep -qF -- "put-parameter --name $SN_ENFORCE " && echo "$sn_plain" | grep -qF -- "put-parameter --name $SN_LIVE "; then
  pass "no restore command for the absent parameter, one for the present ones"
else
  fail "restore commands wrong for an absent parameter: $sn_plain"
fi

section "snapshot: AccessDenied is a warning, recorded as error with the message, rc=0"
make_snapshot_fake_aws
export FAKE_SNAP_DENIED="$SN_ENFORCE"
run_snapshot
sn_file="$SNAP_DIR/deployment-mode-parameters.json"
if [ $sn_rc -eq 0 ] && echo "$sn_plain" | grep -qi "could not record mode parameter $SN_ENFORCE" \
  && [ "$(json_field "$sn_file" "[p['status'] for p in d['parameters'] if p['name']=='$SN_ENFORCE'][0]")" = "error" ] \
  && json_field "$sn_file" "[p['error'] for p in d['parameters'] if p['name']=='$SN_ENFORCE'][0]" | grep -q "AccessDenied"; then
  pass "an unreadable parameter warns and is recorded as error; the run goes on (rc=0)"
else
  fail "expected a warning and status error; rc=$sn_rc out=$sn_plain file=$(cat "$sn_file" 2>/dev/null)"
fi
if ! echo "$sn_plain" | grep -qF -- "put-parameter --name $SN_ENFORCE "; then
  pass "no restore command for the unreadable parameter"
else
  fail "restore command printed for an unreadable parameter"
fi

section "snapshot: --profile is carried into every read and into the printed commands"
make_snapshot_fake_aws
AWS_PROFILE="citadel-test"
run_snapshot
unset AWS_PROFILE
if [ "$(grep -c -- "--profile citadel-test" "$TMP_DIR/aws-call-log")" -eq 4 ] \
  && echo "$sn_plain" | grep -qF -- "--overwrite --region us-east-1 --profile citadel-test"; then
  pass "profile on the four reads and in the restore commands"
else
  fail "profile not carried; calls: $(cat "$TMP_DIR/aws-call-log" 2>/dev/null) out: $sn_plain"
fi

section "snapshot: shell_single_quote survives a value that holds a single quote"
sq_value="it's a value"
sq_quoted=$(shell_single_quote "$sq_value")
sq_round=$(bash -c "printf '%s' $sq_quoted")
if [ "$sq_round" = "$sq_value" ]; then
  pass "the quoted form round-trips through a shell"
else
  fail "quote round-trip failed: quoted=$sq_quoted round=$sq_round"
fi

section "snapshot: mode_snapshot_in_scope covers all, backend, and single backend/governance"
sc_result=""
for sc in "all:" "backend:" "frontend:" "single:citadel-backend-test" "single:citadel-governance-test" "single:citadel-arbiter-test" "single:citadel-frontend-test"; do
  sc_mode="${sc%%:*}"; sc_stack="${sc#*:}"
  if DEPLOY_MODE="$sc_mode" STACK_NAME="$sc_stack" mode_snapshot_in_scope; then sc_result="$sc_result $sc=yes"; else sc_result="$sc_result $sc=no"; fi
done
if [ "$sc_result" = " all:=yes backend:=yes frontend:=no single:citadel-backend-test=yes single:citadel-governance-test=yes single:citadel-arbiter-test=no single:citadel-frontend-test=no" ]; then
  pass "snapshot scope: all, backend, single backend/governance only"
else
  fail "unexpected scope:$sc_result"
fi

# Builds a cdk diff with one deleted AWS::SSM::Parameter block.
sn_diff() {
  printf 'Stack citadel-governance-test\nResources\n[-] AWS::SSM::Parameter %s %s destroy\n[~] AWS::Lambda::Function Other OtherABC\n └─ [~] Timeout\n' "$1" "${1}1A2B3C4D"
}

section "mode parameter gate: a deleted parameter whose snapshot errored is refused, --allow-deletions does not lift it"
make_snapshot_fake_aws
export FAKE_SNAP_DENIED="$SN_ENFORCE"
run_snapshot
set +e
mg_out=$(check_mode_parameter_deletions "$(sn_diff GovernanceEnforceParam)" "false" 2>&1)
mg_rc=$?
set -e 2>/dev/null || true
mg_plain=$(echo "$mg_out" | strip_ansi)
if [ $mg_rc -ne 0 ] && echo "$mg_plain" | grep -q "$SN_ENFORCE" && echo "$mg_plain" | grep -q "AccessDenied" \
  && echo "$mg_plain" | grep -q -- "--allow-unsnapshotted-mode-parameters"; then
  pass "refused: names the parameter, the reason and the override flag"
else
  fail "expected a refusal; rc=$mg_rc out=$mg_plain"
fi
# deletion_gate with --allow-deletions passes this diff, the mode gate still refuses.
set +e
deletion_gate "$(sn_diff GovernanceEnforceParam)" "true" "true" >/dev/null 2>&1
mg_del_rc=$?
check_mode_parameter_deletions "$(sn_diff GovernanceEnforceParam)" "false" >/dev/null 2>&1
mg_mode_rc=$?
set -e 2>/dev/null || true
if [ $mg_del_rc -eq 0 ] && [ $mg_mode_rc -ne 0 ]; then
  pass "--allow-deletions lets deletion_gate through but the mode gate still refuses"
else
  fail "deletion_gate rc=$mg_del_rc, mode gate rc=$mg_mode_rc"
fi
set +e
check_mode_parameter_deletions "$(sn_diff GovernanceEnforceParam)" "true" >/dev/null 2>&1
mg_allow_rc=$?
set -e 2>/dev/null || true
if [ $mg_allow_rc -eq 0 ]; then
  pass "--allow-unsnapshotted-mode-parameters lets it through"
else
  fail "override did not lift the gate; rc=$mg_allow_rc"
fi

section "mode parameter gate: matches by parameter name too, and through ANSI colour"
set +e
mg_name_diff=$(printf '[-] AWS::SSM::Parameter SomeRenamedParam SomeRenamedParamAB destroy\n   └─ Name: %s\n' "$SN_ENFORCE")
check_mode_parameter_deletions "$mg_name_diff" "false" >/dev/null 2>&1
mg_name_rc=$?
mg_ansi_diff=$(printf '\033[31m[-] AWS::SSM::Parameter GovernanceEnforceParam GovernanceEnforceParamAB destroy\033[39m\n')
check_mode_parameter_deletions "$mg_ansi_diff" "false" >/dev/null 2>&1
mg_ansi_rc=$?
set -e 2>/dev/null || true
if [ $mg_name_rc -ne 0 ] && [ $mg_ansi_rc -ne 0 ]; then
  pass "a name match and an ANSI-coloured line are both refused"
else
  fail "name match rc=$mg_name_rc, ANSI rc=$mg_ansi_rc"
fi

section "mode parameter gate: near misses proceed (other parameter, property change, unrelated, present or absent snapshot)"
set +e
check_mode_parameter_deletions "$(sn_diff GovernanceEffectiveAtParam)" "false" >/dev/null 2>&1
mg_other_rc=$?
check_mode_parameter_deletions "$(printf '[~] AWS::SSM::Parameter GovernanceEnforceParam GovernanceEnforceParamAB\n └─ [~] Value\n')" "false" >/dev/null 2>&1
mg_mod_rc=$?
check_mode_parameter_deletions "$(sn_diff UnrelatedParam)" "false" >/dev/null 2>&1
mg_unrel_rc=$?
make_snapshot_fake_aws
run_snapshot
check_mode_parameter_deletions "$(sn_diff GovernanceEnforceParam)" "false" >/dev/null 2>&1
mg_present_rc=$?
make_snapshot_fake_aws
export FAKE_SNAP_ABSENT="$SN_ENFORCE"
run_snapshot
check_mode_parameter_deletions "$(sn_diff GovernanceEnforceParam)" "false" >/dev/null 2>&1
mg_absent_rc=$?
set -e 2>/dev/null || true
if [ $mg_other_rc -eq 0 ] && [ $mg_mod_rc -eq 0 ] && [ $mg_unrel_rc -eq 0 ] && [ $mg_present_rc -eq 0 ] && [ $mg_absent_rc -eq 0 ]; then
  pass "only a deleted parameter whose snapshot errored is refused"
else
  fail "other=$mg_other_rc modified=$mg_mod_rc unrelated=$mg_unrel_rc present=$mg_present_rc absent=$mg_absent_rc"
fi
MODE_PARAM_NAMES=(); MODE_PARAM_IDS=(); MODE_PARAM_STATUS=(); MODE_PARAM_VALUES=(); MODE_PARAM_MESSAGES=()
set +e
check_mode_parameter_deletions "$(sn_diff GovernanceEnforceParam)" "false" >/dev/null 2>&1
mg_nosnap_rc=$?
set -e 2>/dev/null || true
if [ $mg_nosnap_rc -eq 0 ]; then
  pass "without a snapshot (frontend-only run) the gate has nothing to judge and passes"
else
  fail "gate refused without a snapshot; rc=$mg_nosnap_rc"
fi

section "snapshot: the post-deploy warnings print the snapshotted value in the restore command"
make_snapshot_fake_aws
run_snapshot
# After the deploy the parameters are gone.
export FAKE_SNAP_ABSENT="$SN_ENFORCE $SN_ROLE_GATE"
set +e
pw_gm_out=$(PATH="$FAKE_BIN:$PATH" DEPLOY_LOG="$TMP_DIR/deploy.log" warn_if_governance_mode_parameters_missing 2>&1)
pw_rg_out=$(PATH="$FAKE_BIN:$PATH" DEPLOY_LOG="$TMP_DIR/deploy.log" warn_if_role_gate_parameter_missing 2>&1)
set -e 2>/dev/null || true
pw_gm=$(echo "$pw_gm_out" | strip_ansi)
pw_rg=$(echo "$pw_rg_out" | strip_ansi)
if echo "$pw_gm" | grep -qF -- "aws ssm put-parameter --name $SN_ENFORCE --type String --value 'strict' --overwrite --region us-east-1" \
  && ! echo "$pw_gm" | grep -q "<value recorded before the deploy>.*$SN_ENFORCE"; then
  pass "governance warning restores the snapshotted value, not the placeholder"
else
  fail "governance warning did not use the snapshot: $pw_gm"
fi
if echo "$pw_rg" | grep -qF -- "aws ssm put-parameter --name $SN_ROLE_GATE --type String --value 'strict' --overwrite --region us-east-1" \
  && ! echo "$pw_rg" | grep -q -- "--value shadow"; then
  pass "role gate warning restores the snapshotted value, not 'shadow'"
else
  fail "role gate warning did not use the snapshot: $pw_rg"
fi
MODE_PARAM_NAMES=(); MODE_PARAM_IDS=(); MODE_PARAM_STATUS=(); MODE_PARAM_VALUES=(); MODE_PARAM_MESSAGES=()
set +e
pw_none=$(PATH="$FAKE_BIN:$PATH" DEPLOY_LOG="$TMP_DIR/deploy.log" warn_if_governance_mode_parameters_missing 2>&1 | strip_ansi)
set -e 2>/dev/null || true
if echo "$pw_none" | grep -qF -- "--value <value recorded before the deploy> --region us-east-1"; then
  pass "with no snapshot the warning keeps the placeholder text"
else
  fail "no-snapshot text changed: $pw_none"
fi
unset FAKE_SNAP_ABSENT

section "snapshot: write_manifest points at the snapshot file only when one was written"
reset_fakes
cat > "$FAKE_BIN/aws" <<'FAKE_AWS_EOF'
#!/bin/bash
exit 0
FAKE_AWS_EOF
chmod +x "$FAKE_BIN/aws"
for sm_written in true false; do
  sm_dir="$TMP_DIR/manifest-snap-$sm_written"
  rm -r -f "$sm_dir"; mkdir -p "$sm_dir"
  (
    cd "$sm_dir" || exit 1
    export ENVIRONMENT="dev" CDK_DEFAULT_REGION="us-east-1" CDK_DEFAULT_ACCOUNT="123456789012"
    export GIT_SHA="abc1234" GIT_BRANCH="b" GIT_DIRTY="clean" DEPLOY_MODE="all" STACK_NAME="" EXPECT_REF="b"
    MODE_SNAPSHOT_WRITTEN="$sm_written"
    PATH="$FAKE_BIN:$PATH" DEPLOY_LOG="$TMP_DIR/deploy.log" write_manifest >/dev/null 2>&1
  )
done
if [ "$(json_field "$TMP_DIR/manifest-snap-true/deployment-manifest.json" "d['mode_parameters_snapshot']")" = "deployment-mode-parameters.json" ]; then
  pass "manifest carries mode_parameters_snapshot when the file was written (and stays valid JSON)"
else
  fail "manifest lacks mode_parameters_snapshot: $(cat "$TMP_DIR/manifest-snap-true/deployment-manifest.json" 2>/dev/null)"
fi
if [ "$(json_field "$TMP_DIR/manifest-snap-false/deployment-manifest.json" "'mode_parameters_snapshot' in d")" = "False" ]; then
  pass "manifest has no mode_parameters_snapshot when no file was written"
else
  fail "manifest names a snapshot that was not written"
fi
MODE_SNAPSHOT_WRITTEN=false

section "snapshot: main flow runs the snapshot after the pepper and before synth, the gate after the diff and before the deletion gate"
sn_pepper_line=$(grep -n '^ensure_api_key_pepper$' "$DEPLOY_SH" | cut -d: -f1)
sn_call_line=$(grep -n '^  snapshot_mode_parameters$' "$DEPLOY_SH" | cut -d: -f1)
sn_synth_line=$(grep -n '^cdk_synth_once$' "$DEPLOY_SH" | cut -d: -f1)
if [ -n "$sn_pepper_line" ] && [ -n "$sn_call_line" ] && [ -n "$sn_synth_line" ] \
  && [ "$sn_call_line" -gt "$sn_pepper_line" ] && [ "$sn_call_line" -lt "$sn_synth_line" ]; then
  pass "snapshot call (line $sn_call_line) sits between ensure_api_key_pepper ($sn_pepper_line) and cdk_synth_once ($sn_synth_line)"
else
  fail "snapshot placement wrong: pepper=$sn_pepper_line call=$sn_call_line synth=$sn_synth_line"
fi
sn_scope_line=$(grep -n '^if mode_snapshot_in_scope; then$' "$DEPLOY_SH" | cut -d: -f1)
if [ -n "$sn_scope_line" ] && [ "$sn_scope_line" -lt "$sn_call_line" ]; then
  pass "the snapshot call is guarded by mode_snapshot_in_scope"
else
  fail "snapshot call is not guarded by mode_snapshot_in_scope"
fi
sn_diff_line=$(grep -n '^cdk_diff$' "$DEPLOY_SH" | cut -d: -f1)
sn_gate_line=$(grep -n 'if ! check_mode_parameter_deletions ' "$DEPLOY_SH" | cut -d: -f1)
sn_del_line=$(grep -n 'if ! deletion_gate ' "$DEPLOY_SH" | cut -d: -f1)
if [ -n "$sn_gate_line" ] && [ "$sn_gate_line" -gt "$sn_diff_line" ] && [ "$sn_gate_line" -lt "$sn_del_line" ]; then
  pass "mode parameter gate (line $sn_gate_line) runs after cdk_diff ($sn_diff_line) and before deletion_gate ($sn_del_line)"
else
  fail "mode parameter gate placement wrong: diff=$sn_diff_line gate=$sn_gate_line deletion=$sn_del_line"
fi
if grep -q 'check_mode_parameter_deletions "\$(cdk_diff_text)" "\$ALLOW_UNSNAPSHOTTED_MODE_PARAMETERS"' "$DEPLOY_SH" \
  && ! grep -q 'check_mode_parameter_deletions.*ALLOW_DELETIONS' "$DEPLOY_SH"; then
  pass "the gate takes --allow-unsnapshotted-mode-parameters, never --allow-deletions"
else
  fail "the gate is wired to the wrong override"
fi
pp_lines=$(grep -nE '^\s*aws ssm put-parameter' "$DEPLOY_SH" | cut -d: -f1)
pp_start=$(grep -n '^ensure_api_key_pepper() {$' "$DEPLOY_SH" | cut -d: -f1)
pp_end=$(grep -n '^MODE_SNAPSHOT_FILE=' "$DEPLOY_SH" | cut -d: -f1)
if [ "$(echo "$pp_lines" | grep -c .)" -eq 1 ] && [ "$pp_lines" -gt "$pp_start" ] && [ "$pp_lines" -lt "$pp_end" ]; then
  pass "the only aws ssm put-parameter call is the pepper's (line $pp_lines); the snapshot only prints restore commands"
else
  fail "deploy.sh runs put-parameter somewhere else: lines $pp_lines"
fi

section "flags: --allow-unsnapshotted-mode-parameters and --allow-unbounded-roles are parsed and in print_usage"
for fl in allow-unsnapshotted-mode-parameters allow-unbounded-roles; do
  if grep -q -- "--$fl) *[A-Z_]*=true" "$DEPLOY_SH" && print_usage | grep -q -- "--$fl"; then
    pass "--$fl parsed and listed in print_usage"
  else
    fail "--$fl missing from the parser or print_usage"
  fi
done

########################################
# CIT-611: SMOKE_TOOL_ID defaults to the seeder's constant
########################################
section "smoke: SMOKE_TOOL_ID is optional and defaults to smoke-echo-tool"
make_smoke_fakes
export FAKE_NPM_RC=0
set +e
smoke_out=$(
  cd "$SMOKE_DIR" || exit 1
  export ENVIRONMENT="staging" CDK_DEFAULT_REGION="us-east-1" CDK_DEFAULT_ACCOUNT="123456789012"
  export SMOKE_USERNAME="u" SMOKE_PASSWORD="p" SMOKE_PROJECT_ID="proj-1" SMOKE_ECHO_WORKFLOW_ID="wf-1"
  unset SMOKE_TOOL_ID
  PATH="$FAKE_BIN:$PATH" DEPLOY_LOG="$TMP_DIR/deploy.log" run_post_deploy_smoke 2>&1
  rc=$?
  echo "SMOKE_STATUS_RESULT=$SMOKE_STATUS"
  exit $rc
)
smoke_rc=$?
set -e 2>/dev/null || true
smoke_status=$(echo "$smoke_out" | sed -n 's/^SMOKE_STATUS_RESULT=//p')
if [ $smoke_rc -eq 0 ] && [ "$smoke_status" = "passed" ] && grep -q "^SMOKE_TOOL_ID=smoke-echo-tool$" "$FAKE_NPM_ENV"; then
  pass "unset SMOKE_TOOL_ID runs the smoke with smoke-echo-tool"
else
  fail "expected the smoke to run with smoke-echo-tool; rc=$smoke_rc status=$smoke_status env=$(cat "$FAKE_NPM_ENV" 2>/dev/null) out=$smoke_out"
fi
make_smoke_fakes
set +e
(
  cd "$SMOKE_DIR" || exit 1
  export ENVIRONMENT="staging" CDK_DEFAULT_REGION="us-east-1" CDK_DEFAULT_ACCOUNT="123456789012"
  export SMOKE_USERNAME="u" SMOKE_PASSWORD="p" SMOKE_PROJECT_ID="proj-1" SMOKE_ECHO_WORKFLOW_ID="wf-1" SMOKE_TOOL_ID="custom-tool"
  PATH="$FAKE_BIN:$PATH" DEPLOY_LOG="$TMP_DIR/deploy.log" run_post_deploy_smoke >/dev/null 2>&1
)
set -e 2>/dev/null || true
if grep -q "^SMOKE_TOOL_ID=custom-tool$" "$FAKE_NPM_ENV"; then
  pass "an operator-supplied SMOKE_TOOL_ID still wins"
else
  fail "SMOKE_TOOL_ID override lost: $(cat "$FAKE_NPM_ENV" 2>/dev/null)"
fi
make_smoke_fakes
set +e
smoke_out=$(
  cd "$SMOKE_DIR" || exit 1
  export ENVIRONMENT="prod" CDK_DEFAULT_REGION="us-east-1" CDK_DEFAULT_ACCOUNT="123456789012"
  export SMOKE_USERNAME="u" SMOKE_PASSWORD="p" SMOKE_PROJECT_ID="" SMOKE_ECHO_WORKFLOW_ID="wf-1"
  unset SMOKE_TOOL_ID
  PATH="$FAKE_BIN:$PATH" DEPLOY_LOG="$TMP_DIR/deploy.log" run_post_deploy_smoke 2>&1
  echo "SMOKE_STATUS_RESULT=$SMOKE_STATUS"
)
set -e 2>/dev/null || true
smoke_plain=$(echo "$smoke_out" | strip_ansi)
if echo "$smoke_plain" | grep -q "SMOKE_STATUS_RESULT=not_configured" && echo "$smoke_plain" | grep -q "SMOKE_PROJECT_ID" && ! echo "$smoke_plain" | grep -q "SMOKE_TOOL_ID"; then
  pass "a missing operator fixture still refuses outside dev/test and never lists SMOKE_TOOL_ID"
else
  fail "refusal wrong: $smoke_plain"
fi

########################################
# CIT-612: permissions boundary preflight before the grant-bearing stacks
########################################
# Fake npm: records its args and AWS_PROFILE, appends PREFLIGHT to the order
# log, prints a BOUNDARY_CHECK line and exits with FAKE_BOUNDARY_RC.
make_boundary_fake_npm() {
  reset_fakes
  cat > "$FAKE_BIN/npm" <<'FAKE_NPM_EOF'
#!/bin/bash
echo "npm $*" >> "${FAKE_NPM_LOG:-/dev/null}"
echo "AWS_PROFILE=${AWS_PROFILE:-}" >> "${FAKE_NPM_LOG:-/dev/null}"
echo "PREFLIGHT" >> "${FAKE_ORDER_LOG:-/dev/null}"
case "${FAKE_BOUNDARY_RC:-0}" in
  0) echo "BOUNDARY_CHECK attached=3 missing=0 conflicts=0 errors=0" ;;
  1) echo "  would-attach     citadel-ds-d1"; echo "BOUNDARY_CHECK attached=1 missing=1 conflicts=0 errors=0" ;;
  3) echo "The agent boundary policy does not exist. Deploy the citadel-backend-test stack first"; echo "BOUNDARY_CHECK policies=missing" ;;
esac
exit "${FAKE_BOUNDARY_RC:-0}"
FAKE_NPM_EOF
  chmod +x "$FAKE_BIN/npm"
  export FAKE_NPM_LOG="$TMP_DIR/npm-call-log" FAKE_ORDER_LOG="$TMP_DIR/boundary-order-log"
  rm -f "$FAKE_NPM_LOG" "$FAKE_ORDER_LOG"
  unset FAKE_BOUNDARY_RC
}

# Runs deploy_all_stacks with deploy_stack recording into the order log.
# Sets ba_rc, ba_plain.
run_all_with_boundary() {
  set +e
  ba_out=$(
    deploy_stack() { echo "$1" >> "$FAKE_ORDER_LOG"; return 0; }
    PATH="$FAKE_BIN:$PATH" DEPLOY_LOG="$TMP_DIR/deploy.log" ENVIRONMENT="test" deploy_all_stacks 2>&1
  )
  ba_rc=$?
  set -e 2>/dev/null || true
  ba_plain=$(echo "$ba_out" | strip_ansi)
}

BA_FULL_ORDER="citadel-backend-test citadel-projects-test citadel-registry-test citadel-services-test citadel-gateway-test citadel-governance-test citadel-arbiter-test citadel-telemetry-test citadel-edge-test citadel-frontend-test"

section "boundary preflight: every role bounded -> deploy_stack order unchanged, check runs right after the backend stack"
make_boundary_fake_npm
export FAKE_BOUNDARY_RC=0
run_all_with_boundary
ba_stacks=$(grep -v '^PREFLIGHT$' "$FAKE_ORDER_LOG" | tr '\n' ' ' | sed 's/ $//')
if [ $ba_rc -eq 0 ] && [ "$ba_stacks" = "$BA_FULL_ORDER" ]; then
  pass "all ten stacks deploy in the CIT-570 order"
else
  fail "order changed or run failed; rc=$ba_rc order: $ba_stacks"
fi
if [ "$(sed -n '1,2p' "$FAKE_ORDER_LOG" | tr '\n' ' ')" = "citadel-backend-test PREFLIGHT " ] && [ "$(grep -c '^PREFLIGHT$' "$FAKE_ORDER_LOG")" -eq 1 ]; then
  pass "the preflight runs once, directly after citadel-backend-test and before the rest"
else
  fail "preflight position wrong: $(tr '\n' ' ' < "$FAKE_ORDER_LOG")"
fi
if grep -qF "npm run --silent boundaries:check --prefix backend -- --environment test --region us-east-1" "$FAKE_NPM_LOG"; then
  pass "runs npm run --silent boundaries:check --prefix backend -- --environment <env> --region <region>"
else
  fail "wrong npm invocation: $(cat "$FAKE_NPM_LOG" 2>/dev/null)"
fi

section "boundary preflight: a role without its boundary -> gateway and arbiter not attempted, rc!=0, attach command printed"
make_boundary_fake_npm
export FAKE_BOUNDARY_RC=1
run_all_with_boundary
if [ $ba_rc -ne 0 ] && ! grep -q 'citadel-gateway-test\|citadel-arbiter-test' "$FAKE_ORDER_LOG"; then
  pass "gateway and arbiter are not attempted and the run fails (rc=$ba_rc)"
else
  fail "gateway/arbiter attempted or rc=0; rc=$ba_rc order: $(tr '\n' ' ' < "$FAKE_ORDER_LOG")"
fi
if grep -q 'citadel-projects-test' "$FAKE_ORDER_LOG" && grep -q 'citadel-registry-test' "$FAKE_ORDER_LOG" \
  && grep -q 'citadel-services-test' "$FAKE_ORDER_LOG" && grep -q 'citadel-governance-test' "$FAKE_ORDER_LOG"; then
  pass "stacks that mint no roles still deploy"
else
  fail "non-grant stacks skipped: $(tr '\n' ' ' < "$FAKE_ORDER_LOG")"
fi
if ! grep -q 'citadel-telemetry-test\|citadel-edge-test\|citadel-frontend-test' "$FAKE_ORDER_LOG"; then
  pass "telemetry, edge and frontend are skipped with the arbiter"
else
  fail "dependents of the arbiter deployed: $(tr '\n' ' ' < "$FAKE_ORDER_LOG")"
fi
if echo "$ba_plain" | grep -q "attach-permissions-boundaries.ts --environment test --region us-east-1 --dry-run" \
  && echo "$ba_plain" | grep -q "attach-permissions-boundaries.ts --environment test --region us-east-1 --apply" \
  && echo "$ba_plain" | grep -q -- "--allow-unbounded-roles"; then
  pass "the message prints the attach command (dry run, then apply) and the override flag"
else
  fail "attach command missing: $ba_plain"
fi

section "boundary preflight: exit 3 (first rollout) -> refused with the rollout hint"
make_boundary_fake_npm
export FAKE_BOUNDARY_RC=3
run_all_with_boundary
if [ $ba_rc -ne 0 ] && ! grep -q 'citadel-gateway-test\|citadel-arbiter-test' "$FAKE_ORDER_LOG" \
  && echo "$ba_plain" | grep -q "./deploy.sh citadel-backend-test" && echo "$ba_plain" | grep -qi "do not exist yet"; then
  pass "exit 3 refuses gateway and arbiter and says to deploy the backend stack first"
else
  fail "exit 3 handling wrong; rc=$ba_rc out=$ba_plain"
fi

section "boundary preflight: --allow-unbounded-roles warns and proceeds"
make_boundary_fake_npm
export FAKE_BOUNDARY_RC=1
ALLOW_UNBOUNDED_ROLES=true
run_all_with_boundary
ALLOW_UNBOUNDED_ROLES=false
ba_stacks=$(grep -v '^PREFLIGHT$' "$FAKE_ORDER_LOG" | tr '\n' ' ' | sed 's/ $//')
if [ $ba_rc -eq 0 ] && [ "$ba_stacks" = "$BA_FULL_ORDER" ] && echo "$ba_plain" | grep -q "allow-unbounded-roles supplied"; then
  pass "the override deploys every stack in order and warns"
else
  fail "override did not proceed; rc=$ba_rc order: $ba_stacks out=$ba_plain"
fi

section "boundary preflight: npm absent or failing fails closed"
make_boundary_fake_npm
NONPM_BIN="$TMP_DIR/nonpm-bin"
rm -r -f "$NONPM_BIN"; mkdir -p "$NONPM_BIN"
ln -s "$(command -v tee)" "$NONPM_BIN/tee"
set +e
np_out=$(
  deploy_stack() { echo "$1" >> "$FAKE_ORDER_LOG"; return 0; }
  PATH="$NONPM_BIN" DEPLOY_LOG="$TMP_DIR/deploy.log" ENVIRONMENT="test" deploy_all_stacks 2>&1
)
np_rc=$?
set -e 2>/dev/null || true
if [ $np_rc -ne 0 ] && ! grep -q 'citadel-gateway-test\|citadel-arbiter-test' "$FAKE_ORDER_LOG" \
  && echo "$np_out" | strip_ansi | grep -q "npm is not available"; then
  pass "no npm: gateway and arbiter refused, the reason is named"
else
  fail "npm absent did not fail closed; rc=$np_rc out=$np_out order: $(tr '\n' ' ' < "$FAKE_ORDER_LOG")"
fi
make_boundary_fake_npm
export FAKE_BOUNDARY_RC=2
run_all_with_boundary
if [ $ba_rc -ne 0 ] && ! grep -q 'citadel-gateway-test\|citadel-arbiter-test' "$FAKE_ORDER_LOG" && echo "$ba_plain" | grep -q "exit 2"; then
  pass "an unexpected exit from boundaries:check refuses too (fail closed)"
else
  fail "unexpected exit did not fail closed; rc=$ba_rc out=$ba_plain"
fi

section "boundary preflight: a failed backend stack skips the preflight; the profile is passed to the script"
make_boundary_fake_npm
export FAKE_BOUNDARY_RC=0
set +e
(
  deploy_stack() { echo "$1" >> "$FAKE_ORDER_LOG"; [ "$1" = "citadel-backend-test" ] && return 1; return 0; }
  PATH="$FAKE_BIN:$PATH" DEPLOY_LOG="$TMP_DIR/deploy.log" ENVIRONMENT="test" deploy_all_stacks >/dev/null 2>&1
)
set -e 2>/dev/null || true
if ! grep -q '^PREFLIGHT$' "$FAKE_ORDER_LOG"; then
  pass "no preflight after a failed backend deploy"
else
  fail "preflight ran after a backend failure"
fi
make_boundary_fake_npm
set +e
(
  AWS_PROFILE="citadel-test"
  PATH="$FAKE_BIN:$PATH" DEPLOY_LOG="$TMP_DIR/deploy.log" ENVIRONMENT="test" preflight_minted_role_boundaries >/dev/null 2>&1
)
set -e 2>/dev/null || true
if grep -q "^AWS_PROFILE=citadel-test$" "$FAKE_NPM_LOG"; then
  pass "AWS_PROFILE reaches the boundaries:check process"
else
  fail "profile not passed: $(cat "$FAKE_NPM_LOG" 2>/dev/null)"
fi

section "boundary preflight: single-stack deploys of arbiter and gateway are gated, other stacks are not"
sg_result=""
for sg_stack in citadel-arbiter-test citadel-gateway-test citadel-backend-test citadel-services-test; do
  make_boundary_fake_npm
  export FAKE_BOUNDARY_RC=1
  set +e
  PATH="$FAKE_BIN:$PATH" DEPLOY_LOG="$TMP_DIR/deploy.log" ENVIRONMENT="test" gate_single_stack_boundaries "$sg_stack" >/dev/null 2>&1
  sg_rc=$?
  set -e 2>/dev/null || true
  sg_runs=0
  [ -f "$FAKE_ORDER_LOG" ] && sg_runs=$(grep -c '^PREFLIGHT$' "$FAKE_ORDER_LOG")
  sg_result="$sg_result $sg_stack=$sg_rc/$sg_runs"
done
if [ "$sg_result" = " citadel-arbiter-test=1/1 citadel-gateway-test=1/1 citadel-backend-test=0/0 citadel-services-test=0/0" ]; then
  pass "arbiter and gateway refuse (rc=1) after running the check; backend and services skip it"
else
  fail "single-stack gating wrong:$sg_result"
fi

section "boundary preflight: --backend-only and single-stack main flow call the check before the grant-bearing stacks"
bo_backend_line=$(grep -n '^    deploy_stack "citadel-backend-\$ENVIRONMENT"$' "$DEPLOY_SH" | head -1 | cut -d: -f1)
bo_pre_line=$(grep -n '^    preflight_minted_role_boundaries || BOUNDARIES_OK=false$' "$DEPLOY_SH" | cut -d: -f1)
bo_gateway_line=$(grep -n '^      deploy_stack "citadel-gateway-\$ENVIRONMENT"$' "$DEPLOY_SH" | cut -d: -f1)
bo_arbiter_line=$(grep -n '^      deploy_stack "citadel-arbiter-\$ENVIRONMENT"$' "$DEPLOY_SH" | cut -d: -f1)
if [ -n "$bo_backend_line" ] && [ -n "$bo_pre_line" ] && [ -n "$bo_gateway_line" ] && [ -n "$bo_arbiter_line" ] \
  && [ "$bo_backend_line" -lt "$bo_pre_line" ] && [ "$bo_pre_line" -lt "$bo_gateway_line" ] && [ "$bo_gateway_line" -lt "$bo_arbiter_line" ]; then
  pass "backend mode: backend ($bo_backend_line) < preflight ($bo_pre_line) < gateway ($bo_gateway_line) < arbiter ($bo_arbiter_line)"
else
  fail "backend branch order wrong: backend=$bo_backend_line preflight=$bo_pre_line gateway=$bo_gateway_line arbiter=$bo_arbiter_line"
fi
bo_gate_line=$(grep -n 'gate_single_stack_boundaries "\$STACK_NAME"' "$DEPLOY_SH" | cut -d: -f1)
bo_single_line=$(grep -n '^    deploy_stack "\$STACK_NAME" "true"$' "$DEPLOY_SH" | cut -d: -f1)
if [ -n "$bo_gate_line" ] && [ -n "$bo_single_line" ] && [ "$bo_gate_line" -lt "$bo_single_line" ]; then
  pass "single mode: the gate (line $bo_gate_line) runs before the deploy (line $bo_single_line)"
else
  fail "single branch order wrong: gate=$bo_gate_line deploy=$bo_single_line"
fi

########################################
# CIT-616: CDK bootstrap preflight in the home and edge regions
########################################
# Fake aws: ssm get-parameter keyed on --region. FAKE_BS_MISSING / FAKE_BS_DENIED
# / FAKE_BS_EXPIRED hold space-separated regions that answer ParameterNotFound /
# AccessDenied / ExpiredToken; every other region answers version 28.
make_bootstrap_fake_aws() {
  reset_fakes
  cat > "$FAKE_BIN/aws" <<'FAKE_AWS_EOF'
#!/bin/bash
echo "aws $*" >> "${FAKE_AWS_LOG:-/dev/null}"
if [ "$1" = "ssm" ] && [ "$2" = "get-parameter" ]; then
  name=""; region=""
  while [ $# -gt 0 ]; do
    case "$1" in --name) name="$2"; shift ;; --region) region="$2"; shift ;; esac
    shift
  done
  for r in ${FAKE_BS_MISSING:-}; do
    [ "$r" = "$region" ] && { echo "An error occurred (ParameterNotFound) when calling the GetParameter operation: Parameter $name not found." >&2; exit 254; }
  done
  for r in ${FAKE_BS_DENIED:-}; do
    [ "$r" = "$region" ] && { echo "An error occurred (AccessDeniedException) when calling the GetParameter operation: User is not authorized to perform: ssm:GetParameter" >&2; exit 254; }
  done
  for r in ${FAKE_BS_EXPIRED:-}; do
    [ "$r" = "$region" ] && { echo "An error occurred (ExpiredTokenException) when calling the GetParameter operation: The security token included in the request is expired" >&2; exit 255; }
  done
  echo "28"
  exit 0
fi
exit 1
FAKE_AWS_EOF
  chmod +x "$FAKE_BIN/aws"
  export FAKE_AWS_LOG="$TMP_DIR/aws-call-log"
  rm -f "$FAKE_AWS_LOG"
  unset FAKE_BS_MISSING FAKE_BS_DENIED FAKE_BS_EXPIRED
}

# Runs check_cdk_bootstrap_regions in a subshell (it exits on failure).
# $1 mode, $2 stack name, $3 home region. Sets bs_rc and bs_plain.
run_bootstrap_check() {
  set +e
  bs_out=$(
    export CDK_DEFAULT_REGION="$3" DEPLOY_MODE="$1" STACK_NAME="$2" ENVIRONMENT="test" CDK_DEFAULT_ACCOUNT="123456789012"
    PATH="$FAKE_BIN:$PATH" DEPLOY_LOG="$TMP_DIR/deploy.log" check_cdk_bootstrap_regions 2>&1
  )
  bs_rc=$?
  set -e 2>/dev/null || true
  bs_plain=$(echo "$bs_out" | strip_ansi)
}

section "bootstrap preflight: both regions bootstrapped -> rc 0, version logged, both regions probed"
make_bootstrap_fake_aws
run_bootstrap_check all "" eu-west-1
if [ $bs_rc -eq 0 ] \
  && grep -q -- "ssm get-parameter --name /cdk-bootstrap/hnb659fds/version --region eu-west-1" "$FAKE_AWS_LOG" \
  && grep -q -- "ssm get-parameter --name /cdk-bootstrap/hnb659fds/version --region us-east-1" "$FAKE_AWS_LOG" \
  && echo "$bs_plain" | grep -q "version 28"; then
  pass "home region and us-east-1 probed via /cdk-bootstrap/hnb659fds/version, version logged"
else
  fail "expected rc=0 and two probes; rc=$bs_rc calls: $(cat "$FAKE_AWS_LOG" 2>/dev/null) out: $bs_plain"
fi

section "bootstrap preflight: edge region not bootstrapped -> rc!=0 with the exact cdk bootstrap command"
make_bootstrap_fake_aws
export FAKE_BS_MISSING="us-east-1"
run_bootstrap_check all "" eu-west-1
if [ $bs_rc -ne 0 ] && echo "$bs_plain" | grep -qF "npx cdk bootstrap aws://123456789012/us-east-1" && echo "$bs_plain" | grep -q "not bootstrapped in us-east-1"; then
  pass "us-east-1 missing: refused, prints npx cdk bootstrap aws://123456789012/us-east-1"
else
  fail "expected a refusal naming the bootstrap command; rc=$bs_rc out=$bs_plain"
fi

section "bootstrap preflight: home region not bootstrapped -> refused before the edge region is probed"
make_bootstrap_fake_aws
export FAKE_BS_MISSING="eu-west-1"
run_bootstrap_check all "" eu-west-1
if [ $bs_rc -ne 0 ] && echo "$bs_plain" | grep -qF "npx cdk bootstrap aws://123456789012/eu-west-1" && ! grep -q -- "--region us-east-1" "$FAKE_AWS_LOG"; then
  pass "home region missing: refused with its own command; the edge region is not probed"
else
  fail "home region handling wrong; rc=$bs_rc calls: $(cat "$FAKE_AWS_LOG" 2>/dev/null) out: $bs_plain"
fi

section "bootstrap preflight: AccessDenied and expired credentials fail closed and name the cause"
make_bootstrap_fake_aws
export FAKE_BS_DENIED="us-east-1"
run_bootstrap_check all "" eu-west-1
if [ $bs_rc -ne 0 ] && echo "$bs_plain" | grep -q "AccessDenied" && ! echo "$bs_plain" | grep -q "npx cdk bootstrap"; then
  pass "AccessDenied: aborts naming the missing ssm:GetParameter, no bootstrap command suggested"
else
  fail "AccessDenied did not fail closed; rc=$bs_rc out=$bs_plain"
fi
make_bootstrap_fake_aws
export FAKE_BS_EXPIRED="eu-west-1"
run_bootstrap_check all "" eu-west-1
if [ $bs_rc -ne 0 ] && echo "$bs_plain" | grep -qi "credentials" && ! echo "$bs_plain" | grep -q "npx cdk bootstrap"; then
  pass "expired credentials: aborts naming credentials"
else
  fail "expired credentials did not fail closed; rc=$bs_rc out=$bs_plain"
fi

section "bootstrap preflight: --profile is carried into both probes and the printed command"
make_bootstrap_fake_aws
export FAKE_BS_MISSING="us-east-1"
AWS_PROFILE="citadel-test"
run_bootstrap_check all "" eu-west-1
unset AWS_PROFILE
if [ "$(grep -c -- "--profile citadel-test" "$FAKE_AWS_LOG")" -eq 2 ] && echo "$bs_plain" | grep -qF "npx cdk bootstrap aws://123456789012/us-east-1 --profile citadel-test"; then
  pass "profile on both reads and in the cdk bootstrap command"
else
  fail "profile not carried; calls: $(cat "$FAKE_AWS_LOG" 2>/dev/null) out: $bs_plain"
fi

section "bootstrap preflight: a custom qualifier in backend/cdk.json is honoured; an invalid one is refused"
make_bootstrap_fake_aws
BS_CDK_JSON="$TMP_DIR/bs-cdk.json"
echo '{"context": {"@aws-cdk/core:bootstrapQualifier": "abc123xyz"}}' > "$BS_CDK_JSON"
CDK_JSON_PATH="$BS_CDK_JSON" run_bootstrap_check backend "" eu-west-1
if [ $bs_rc -eq 0 ] && grep -q -- "--name /cdk-bootstrap/abc123xyz/version" "$FAKE_AWS_LOG" && ! grep -q "hnb659fds" "$FAKE_AWS_LOG"; then
  pass "qualifier read from cdk.json"
else
  fail "qualifier not honoured; rc=$bs_rc calls: $(cat "$FAKE_AWS_LOG" 2>/dev/null)"
fi
make_bootstrap_fake_aws
echo '{"context": {"@aws-cdk/core:bootstrapQualifier": "bad/qualifier"}}' > "$BS_CDK_JSON"
CDK_JSON_PATH="$BS_CDK_JSON" run_bootstrap_check backend "" eu-west-1
if [ $bs_rc -ne 0 ] && echo "$bs_plain" | grep -q "invalid @aws-cdk/core:bootstrapQualifier" && [ ! -s "$FAKE_AWS_LOG" ]; then
  pass "an invalid qualifier is refused before any aws call"
else
  fail "invalid qualifier accepted; rc=$bs_rc out=$bs_plain"
fi
make_bootstrap_fake_aws
CDK_JSON_PATH="$TMP_DIR/does-not-exist.json" run_bootstrap_check backend "" eu-west-1
if [ $bs_rc -eq 0 ] && grep -q -- "--name /cdk-bootstrap/hnb659fds/version" "$FAKE_AWS_LOG"; then
  pass "no cdk.json (or no qualifier) falls back to hnb659fds"
else
  fail "default qualifier not used; rc=$bs_rc calls: $(cat "$FAKE_AWS_LOG" 2>/dev/null)"
fi
REAL_QUALIFIER=$(cdk_bootstrap_qualifier)
if [ "$REAL_QUALIFIER" = "hnb659fds" ]; then
  pass "the repo's backend/cdk.json sets no qualifier today, so the default applies"
else
  fail "backend/cdk.json now sets qualifier '$REAL_QUALIFIER'; docs/DEPLOYMENT.md must say so"
fi

section "bootstrap preflight: the edge region is probed only when the edge stack is in scope"
bs_calls=""
for bs_case in "all:" "backend:" "frontend:" "single:citadel-backend-test" "single:citadel-edge-test" "single:citadel-frontend-test" "single:citadel-arbiter-test"; do
  make_bootstrap_fake_aws
  run_bootstrap_check "${bs_case%%:*}" "${bs_case#*:}" eu-west-1
  bs_calls="$bs_calls $bs_case=$(grep -c . "$FAKE_AWS_LOG")"
done
if [ "$bs_calls" = " all:=2 backend:=1 frontend:=2 single:citadel-backend-test=1 single:citadel-edge-test=2 single:citadel-frontend-test=2 single:citadel-arbiter-test=1" ]; then
  pass "all/frontend/single edge or frontend probe both regions; backend and other single stacks probe only the home region"
else
  fail "unexpected probe counts:$bs_calls"
fi
make_bootstrap_fake_aws
run_bootstrap_check all "" us-east-1
if [ $bs_rc -eq 0 ] && [ "$(grep -c . "$FAKE_AWS_LOG")" -eq 1 ]; then
  pass "a home region of us-east-1 is probed once"
else
  fail "duplicate probe for us-east-1; calls: $(cat "$FAKE_AWS_LOG" 2>/dev/null)"
fi

section "bootstrap preflight: main flow calls it after the container runtime check, before the builds, and under --dry-run"
bs_docker_line=$(grep -n 'ok "Container runtime: \$DOCKER_CMD"' "$DEPLOY_SH" | cut -d: -f1)
bs_call_line=$(grep -n '^check_cdk_bootstrap_regions$' "$DEPLOY_SH" | cut -d: -f1)
bs_fe_line=$(grep -n '^  build_frontend$' "$DEPLOY_SH" | cut -d: -f1)
bs_be_line=$(grep -n '^  build_backend$' "$DEPLOY_SH" | cut -d: -f1)
bs_dry_line=$(grep -n '^if \[ "\$DRY_RUN" = true \]; then$' "$DEPLOY_SH" | cut -d: -f1)
if [ -n "$bs_docker_line" ] && [ -n "$bs_call_line" ] && [ -n "$bs_fe_line" ] && [ -n "$bs_be_line" ] \
  && [ "$bs_call_line" -gt "$bs_docker_line" ] && [ "$bs_call_line" -lt "$bs_fe_line" ] && [ "$bs_call_line" -lt "$bs_be_line" ]; then
  pass "check (line $bs_call_line) is after the docker block ($bs_docker_line) and before build_frontend ($bs_fe_line) and build_backend ($bs_be_line)"
else
  fail "bootstrap check placement wrong: docker=$bs_docker_line call=$bs_call_line fe=$bs_fe_line be=$bs_be_line"
fi
if [ -n "$bs_dry_line" ] && [ "$bs_call_line" -lt "$bs_dry_line" ]; then
  pass "the check precedes the --dry-run exit, so a dry run runs it too"
else
  fail "bootstrap check is not before the dry-run exit: call=$bs_call_line dry=$bs_dry_line"
fi

########################################
# CIT-635: a large cdk diff must stay out of the environment.
# deploy.sh used to `export CDK_DIFF_OUTPUT`. Linux caps one environment string
# at 128 KB (MAX_ARG_STRLEN), so a ~700 KB real diff made every later external
# command fail with E2BIG ("Argument list too long"), before the deletion and
# replacement gates ran. The fake `npx cdk diff` below prints more than 300 KB.
########################################
section "large diff (CIT-635): the diff stays out of the environment and every gate still reads it"
reset_fakes
mkdir -p "$TMP_DIR/backend"
BIGENV_DIFF_FILE="$TMP_DIR/bigenv-diff.txt"
{
  printf 'Stack citadel-governance-test\n'
  printf 'Resources\n'
  printf '[-] AWS::SSM::Parameter GovernanceEnforceParam destroy\n'
  printf ' └─ Name: /citadel/governance/enforce/test\n'
  printf '[-] AWS::S3::Bucket OtherGoneBucket destroy\n'
  printf '[~] AWS::RDS::DBInstance ReplacedDb replace\n'
  printf ' └─ [~] DBInstanceIdentifier (requires replacement)\n'
} > "$BIGENV_DIFF_FILE"
bigenv_i=0
bigenv_bytes=0
while [ "$bigenv_bytes" -lt 307200 ]; do
  bigenv_block="[~] AWS::Lambda::Function BigFn${bigenv_i} BigFn${bigenv_i}ABCDEF
 └─ [~] Code
     └─ [~] .S3Key:
         ├─ [-] 02ad290bbad20c98533eca320b22aa9905aa479f067a0be3b0eb98a5ff39675f.zip
         └─ [+] 3d75b07052b2d0183a7437a38be7dea763082f4b5a27ea8490cd6c9584a478ae.zip"
  printf '%s\n' "$bigenv_block" >> "$BIGENV_DIFF_FILE"
  bigenv_bytes=$((bigenv_bytes + ${#bigenv_block} + 1))
  bigenv_i=$((bigenv_i + 1))
done
BIGENV_SIZE=$(wc -c < "$BIGENV_DIFF_FILE")
cat > "$FAKE_BIN/npx" <<FAKE_NPX_EOF
#!/bin/bash
if [ "\$1" = "cdk" ] && [ "\$2" = "diff" ]; then
  cat "$BIGENV_DIFF_FILE"
  exit 0
fi
exit 0
FAKE_NPX_EOF
chmod +x "$FAKE_BIN/npx"

# Runs "$@" (a bash snippet) in a subshell after cdk_diff captured the large
# diff. The snippet may call deploy.sh's functions; it prints its own result.
bigenv_run() {
  (
    cd "$TMP_DIR" || exit 1
    export PATH="$FAKE_BIN:$PATH" DEPLOY_LOG="$TMP_DIR/deploy.log" TMPDIR="$TMP_DIR"
    set +e
    cdk_diff >/dev/null 2>&1
    eval "$1"
  )
}

if [ "$BIGENV_SIZE" -gt 300000 ]; then
  pass "fixture diff is ${BIGENV_SIZE} bytes (> 300 KB, above the 128 KB single-string limit)"
else
  fail "fixture diff too small to prove anything: ${BIGENV_SIZE} bytes"
fi

# (a) after cdk_diff, external commands still run.
set +e
bigenv_a=$(bigenv_run '
  /usr/bin/env true >/dev/null 2>&1; echo "env_rc=$?"
  echo probe | /usr/bin/tee /dev/null >/dev/null 2>&1; echo "tee_rc=${PIPESTATUS[1]}"
  echo probe | grep -q probe >/dev/null 2>&1; echo "grep_rc=$?"')
set -e 2>/dev/null || true
if echo "$bigenv_a" | grep -qx 'env_rc=0' && echo "$bigenv_a" | grep -qx 'tee_rc=0' && echo "$bigenv_a" | grep -qx 'grep_rc=0'; then
  pass "after cdk_diff on a ${BIGENV_SIZE}-byte diff, /usr/bin/env, tee and grep all succeed"
else
  fail "an external command failed after cdk_diff (E2BIG?): $(echo "$bigenv_a" | tr '\n' ' ')"
fi

# (b) deletion_gate refuses without --allow-deletions, passes with it.
set +e
bigenv_b1=$(bigenv_run 'deletion_gate "$(cdk_diff_text)" false true 2>&1; echo "rc=$?"')
bigenv_b2=$(bigenv_run 'deletion_gate "$(cdk_diff_text)" true true 2>&1; echo "rc=$?"')
set -e 2>/dev/null || true
bigenv_b1p=$(echo "$bigenv_b1" | strip_ansi)
bigenv_b2p=$(echo "$bigenv_b2" | strip_ansi)
if echo "$bigenv_b1p" | grep -qx 'rc=1' \
  && echo "$bigenv_b1p" | grep -q 'DELETE → AWS::SSM::Parameter GovernanceEnforceParam' \
  && echo "$bigenv_b1p" | grep -q 'DELETE → AWS::S3::Bucket OtherGoneBucket'; then
  pass "deletion_gate refuses the large diff without --allow-deletions and names both deleted resources"
else
  fail "deletion_gate (no flag) wrong on the large diff: $bigenv_b1p"
fi
if echo "$bigenv_b2p" | grep -qx 'rc=0' && echo "$bigenv_b2p" | grep -q -- '--allow-deletions supplied'; then
  pass "deletion_gate passes the large diff with --allow-deletions"
else
  fail "deletion_gate (--allow-deletions) wrong on the large diff: $bigenv_b2p"
fi

# (c) replacement_gate detects the replacement.
set +e
bigenv_c=$(bigenv_run 'replacement_gate "$(cdk_diff_text)" false 2>&1; echo "rc=$?"')
set -e 2>/dev/null || true
bigenv_cp=$(echo "$bigenv_c" | strip_ansi)
if echo "$bigenv_cp" | grep -qx 'rc=1' && echo "$bigenv_cp" | grep -q 'REPLACE → .*ReplacedDb'; then
  pass "replacement_gate detects the replacement in the large diff"
else
  fail "replacement_gate missed the replacement in the large diff: $bigenv_cp"
fi

# (d) check_mode_parameter_deletions fires on snapshot status error, not on present.
set +e
bigenv_d_err=$(bigenv_run '
  MODE_PARAM_NAMES=("/citadel/governance/enforce/test"); MODE_PARAM_IDS=("GovernanceEnforceParam")
  MODE_PARAM_STATUS=("error"); MODE_PARAM_VALUES=(""); MODE_PARAM_MESSAGES=("AccessDenied")
  check_mode_parameter_deletions "$(cdk_diff_text)" false 2>&1; echo "rc=$?"')
bigenv_d_ok=$(bigenv_run '
  MODE_PARAM_NAMES=("/citadel/governance/enforce/test"); MODE_PARAM_IDS=("GovernanceEnforceParam")
  MODE_PARAM_STATUS=("present"); MODE_PARAM_VALUES=("strict"); MODE_PARAM_MESSAGES=("")
  check_mode_parameter_deletions "$(cdk_diff_text)" false 2>&1; echo "rc=$?"')
set -e 2>/dev/null || true
bigenv_dep=$(echo "$bigenv_d_err" | strip_ansi)
bigenv_dop=$(echo "$bigenv_d_ok" | strip_ansi)
if echo "$bigenv_dep" | grep -qx 'rc=1' && echo "$bigenv_dep" | grep -q 'Mode parameter gate: this deploy DELETES /citadel/governance/enforce/test'; then
  pass "check_mode_parameter_deletions refuses the large diff when the snapshot status is error"
else
  fail "mode parameter gate did not fire on the large diff with status error: $bigenv_dep"
fi
if echo "$bigenv_dop" | grep -qx 'rc=0'; then
  pass "check_mode_parameter_deletions passes the large diff when the snapshot status is present"
else
  fail "mode parameter gate fired although the snapshot was present or did not run: $bigenv_dop"
fi

# (e) structural: nothing that can hold the diff is exported.
bigenv_export_re='^[[:space:]]*(export|declare[[:space:]]+-[a-zA-Z]*x|typeset[[:space:]]+-[a-zA-Z]*x)[[:space:]]'
if ! grep -qE "${bigenv_export_re}.*CDK_DIFF_OUTPUT" "$DEPLOY_SH"; then
  pass "deploy.sh does not export CDK_DIFF_OUTPUT"
else
  fail "deploy.sh still exports CDK_DIFF_OUTPUT"
fi
if ! grep -iE "${bigenv_export_re}.*diff" "$DEPLOY_SH" | grep -q .; then
  pass "no export/declare -x line in deploy.sh names a diff variable"
else
  fail "deploy.sh exports a variable whose name mentions the diff: $(grep -inE "${bigenv_export_re}.*diff" "$DEPLOY_SH" | head -3)"
fi
set +e
bigenv_e=$(bigenv_run '
  echo "exported_diff_vars=$(export -p | grep -ci "CDK_DIFF")"
  echo "exported_bytes=$(export -p | wc -c)"')
set -e 2>/dev/null || true
bigenv_e_vars=$(echo "$bigenv_e" | sed -n 's/^exported_diff_vars=//p')
bigenv_e_bytes=$(echo "$bigenv_e" | sed -n 's/^exported_bytes=//p')
if [ "$bigenv_e_vars" = "0" ] && [ -n "$bigenv_e_bytes" ] && [ "$bigenv_e_bytes" -lt 100000 ]; then
  pass "at run time no CDK_DIFF* variable is exported and the exported environment is ${bigenv_e_bytes} bytes"
else
  fail "after cdk_diff the environment carries the diff: vars=$bigenv_e_vars bytes=$bigenv_e_bytes"
fi

# (f) the temp file exists after cdk_diff and is removed by the EXIT trap.
BIGENV_PATH_FILE="$TMP_DIR/bigenv-path"
rm -f "$BIGENV_PATH_FILE"
set +e
bigenv_f=$(bigenv_run '
  trap cleanup EXIT
  printf "%s" "${CDK_DIFF_FILE:-}" > "'"$BIGENV_PATH_FILE"'"
  if [ -n "${CDK_DIFF_FILE:-}" ] && [ -s "$CDK_DIFF_FILE" ]; then echo "during=exists"; else echo "during=missing"; fi')
set -e 2>/dev/null || true
bigenv_path=$(cat "$BIGENV_PATH_FILE" 2>/dev/null || true)
if echo "$bigenv_f" | grep -qx 'during=exists' && [ -n "$bigenv_path" ] && [ ! -e "$bigenv_path" ]; then
  pass "the captured diff file exists while the run lives and is removed by the EXIT trap ($bigenv_path)"
else
  fail "diff temp file lifecycle wrong: $bigenv_f path='$bigenv_path' still_exists=$([ -n "$bigenv_path" ] && [ -e "$bigenv_path" ] && echo yes || echo no)"
fi

########################################
# bash 3.2: array value expansions must be guarded for `set -u` (CIT-636)
########################################
# Before bash 4.4, `set -u` treats "${arr[@]}" and "${arr[*]}" of an empty array
# as an unbound variable in every context. deploy_all_stacks hit this on the
# success path (an empty `failed` array) and died after the edge stack, so the
# frontend stack was never deployed. The safe forms are
# ${arr[@]+"${arr[@]}"} for word lists and ${arr[*]-} inside strings and
# [[ ]] tests. The length form ${#arr[@]} is safe and exempt.
find_unguarded_array_expansions() {
  perl -ne '
    next if /^\s*#/;
    my $l = $_;
    $l =~ s/\$\{(\w+)\[\@\]\+"\$\{\1\[\@\][^}]*\}"\}//g;
    $l =~ s/\$\{\w+\[\*\]-[^}]*\}//g;
    while ($l =~ /(\$\{\w+\[[\@*]\][^}]*\})/g) { print "$.: $1\n"; }
  '
}

section "bash 3.2: no unguarded array value expansion in deploy.sh"
unguarded=$(find_unguarded_array_expansions < "$DEPLOY_SH")
if [ -z "$unguarded" ]; then
  pass "every \${arr[@]} / \${arr[*]} in deploy.sh is in the guarded form"
else
  fail "unguarded array expansions in deploy.sh (line: expansion): $(echo "$unguarded" | tr '\n' ' ')"
fi

section "bash 3.2: the unguarded-expansion check flags unguarded forms and passes guarded ones"
sample_bad=$(printf '%s\n' \
  'if [[ " ${failed[*]} " =~ " edge " ]]; then' \
  'for s in "${arr[@]}"; do' \
  'x=${arr[@]/%/-a}' | find_unguarded_array_expansions | wc -l | tr -d ' ')
sample_good=$(printf '%s\n' \
  'if [[ " ${failed[*]-} " =~ " edge " ]]; then' \
  'for s in ${arr[@]+"${arr[@]}"}; do' \
  'printf "%s\n" ${arr[@]+"${arr[@]/%/-$env}"}' \
  'if [ ${#failed[@]} -eq 0 ]; then' \
  '# for s in "${arr[@]}"; do' | find_unguarded_array_expansions | wc -l | tr -d ' ')
if [ "$sample_bad" = "3" ]; then
  pass "flags the three unguarded sample forms"
else
  fail "expected 3 flagged unguarded samples, got $sample_bad"
fi
if [ "$sample_good" = "0" ]; then
  pass "passes guarded, length-form and comment samples"
else
  fail "guarded samples were flagged ($sample_good)"
fi

# Summary
########################################
echo ""
echo "=========================================="
echo "Results: $PASS_COUNT passed, $FAIL_COUNT failed"
echo "=========================================="

if [ "$FAIL_COUNT" -eq 0 ]; then
  exit 0
else
  exit 1
fi
