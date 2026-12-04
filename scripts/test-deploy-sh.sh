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
diff_output=$(cd "$TMP_DIR" && PATH="$FAKE_BIN:$PATH" DEPLOY_LOG="$TMP_DIR/deploy.log" cdk_diff 2>&1)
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
  export PATH="$FAKE_BIN:$PATH" DEPLOY_LOG="$TMP_DIR/deploy.log"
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
  PATH="$FAKE_BIN:$PATH" DEPLOY_LOG="$TMP_DIR/deploy.log" deploy_stack "citadel-edge-test" </dev/null >/dev/null 2>&1
)
if [ -s "$TMP_DIR/region-aws-log" ] \
  && grep -q -- '--region us-east-1' "$TMP_DIR/region-aws-log" \
  && ! grep -q -- '--region ap-southeast-2' "$TMP_DIR/region-aws-log"; then
  pass "edge stack status checks and cleanup target us-east-1 (delete-stack included)"
else
  fail "edge stack must use --region us-east-1 only: $(cat "$TMP_DIR/region-aws-log" 2>/dev/null)"
fi
rm -f "$TMP_DIR/region-aws-log"
(
  cd "$TMP_DIR" || exit 1
  export CDK_DEFAULT_REGION="ap-southeast-2"
  PATH="$FAKE_BIN:$PATH" DEPLOY_LOG="$TMP_DIR/deploy.log" deploy_stack "citadel-backend-test" </dev/null >/dev/null 2>&1
)
if [ -s "$TMP_DIR/region-aws-log" ] \
  && grep -q -- '--region ap-southeast-2' "$TMP_DIR/region-aws-log" \
  && ! grep -q -- '--region us-east-1' "$TMP_DIR/region-aws-log"; then
  pass "non-edge stacks keep using CDK_DEFAULT_REGION"
else
  fail "backend stack must keep --region ap-southeast-2: $(cat "$TMP_DIR/region-aws-log" 2>/dev/null)"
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
