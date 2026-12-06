#!/bin/bash
# Runs INSIDE the public.ecr.aws/docker/library/bash:3.2 container, started by
# scripts/test-deploy-sh-bash32.sh. Do not run it on a host with a newer bash:
# the first check fails when the shell is not 3.2.x.
#
# Sources deploy.sh (DEPLOY_SH_SOURCE_ONLY=1) and drives the functions whose
# array expansions crashed bash older than 4.4 under `set -u` (CIT-636), with
# deploy_stack and preflight_minted_role_boundaries stubbed. No AWS, CDK or
# network call is made.

set -u

REPO_ROOT="${REPO_ROOT:-/w}"
DEPLOY_SH="$REPO_ROOT/deploy.sh"
WORK="$(mktemp -d "${TMPDIR:-/tmp}/deploy-bash32.XXXXXX")"
cleanup_work() { rm -rf "$WORK"; }
trap cleanup_work EXIT

PASS=0
FAIL=0
pass() { PASS=$((PASS + 1)); echo "  ok   $1"; }
fail() { FAIL=$((FAIL + 1)); echo "  FAIL $1"; }

echo "== bash version =="
echo "BASH_VERSION=$BASH_VERSION"
case "$BASH_VERSION" in
  3.2.*) pass "running under bash 3.2.x" ;;
  *) fail "expected bash 3.2.x, got $BASH_VERSION" ;;
esac

# The image is Alpine + busybox: tee, date and mktemp are present, which is all
# deploy.sh needs while it is sourced and for the functions exercised below.
export ENVIRONMENT="test"
export CDK_DEFAULT_REGION="us-east-1"
export CDK_DEFAULT_ACCOUNT="123456789012"
export DEPLOY_SH_SOURCE_ONLY=1
# shellcheck disable=SC1090
source "$DEPLOY_SH"
# deploy.sh installs its own EXIT trap and turns on `set -e`; the checks below
# read exit codes themselves.
trap - EXIT
trap cleanup_work EXIT
set +e
DEPLOY_LOG="$WORK/deploy.log"
: > "$DEPLOY_LOG"

ORDER="$WORK/order"
FAIL_STACK=""

# Stubs. deploy_stack records its argument and succeeds unless FAIL_STACK names it.
deploy_stack() {
  echo "$1" >> "$ORDER"
  [ "$1" != "$FAIL_STACK" ]
}
preflight_minted_role_boundaries() { return 0; }

run_all() {
  : > "$ORDER"
  FAIL_STACK="$1"
  all_out=$(deploy_all_stacks 2>&1)
  all_rc=$?
}

echo "== deploy_all_stacks: success path (the path that crashed) =="
run_all ""
if [ "$all_rc" -eq 0 ]; then
  pass "returns 0 when every stack deploys"
else
  fail "returned $all_rc: $all_out"
fi
last_two=$(tail -n 2 "$ORDER" | tr '\n' ' ')
if [ "$last_two" = "citadel-edge-test citadel-frontend-test " ]; then
  pass "order ends with citadel-edge-test then citadel-frontend-test"
else
  fail "order ends with: $last_two"
fi
if [ "$(wc -l < "$ORDER" | tr -d ' ')" = "10" ]; then
  pass "all ten stacks were deployed"
else
  fail "stacks deployed: $(tr '\n' ' ' < "$ORDER")"
fi
case "$all_out" in
  *"unbound variable"*) fail "output mentions an unbound variable: $all_out" ;;
  *) pass "no unbound variable error" ;;
esac

echo "== deploy_all_stacks: edge fails, frontend is skipped =="
run_all "citadel-edge-test"
if [ "$all_rc" -ne 0 ]; then
  pass "returns non-zero when the edge stack fails"
else
  fail "returned 0 although the edge stack failed"
fi
if grep -qx 'citadel-edge-test' "$ORDER" && ! grep -qx 'citadel-frontend-test' "$ORDER"; then
  pass "frontend is not deployed after an edge failure"
else
  fail "order: $(tr '\n' ' ' < "$ORDER")"
fi
case "$all_out" in
  *"Failed stacks: edge"*) pass "reports the failed stack list" ;;
  *) fail "no 'Failed stacks: edge' in output: $all_out" ;;
esac

echo "== deploy_all_stacks: backend fails, dependents are skipped =="
run_all "citadel-backend-test"
if [ "$all_rc" -ne 0 ] && [ "$(wc -l < "$ORDER" | tr -d ' ')" = "1" ]; then
  pass "only the backend stack is attempted and the run fails"
else
  fail "rc=$all_rc order: $(tr '\n' ' ' < "$ORDER")"
fi

echo "== resolve_deployed_stack_names (KNOWN_STACKS suffix expansion) =="
DEPLOY_MODE=all
names=$(resolve_deployed_stack_names | tr '\n' ' ')
case "$names" in
  "citadel-backend-test "*"citadel-edge-test citadel-frontend-test ") pass "all mode lists every stack with the -test suffix" ;;
  *) fail "all mode: $names" ;;
esac
DEPLOY_MODE=backend
names=$(resolve_deployed_stack_names | tr '\n' ' ')
case "$names" in
  *citadel-edge-test*|*citadel-frontend-test*) fail "backend mode includes edge or frontend: $names" ;;
  "citadel-backend-test "*) pass "backend mode leaves out edge and frontend" ;;
  *) fail "backend mode: $names" ;;
esac

echo "== is_known_stack_arg =="
if [ "$(is_known_stack_arg citadel-edge test)" = "citadel-edge-test" ]; then
  pass "a bare known stack name resolves"
else
  fail "bare stack name did not resolve"
fi
if is_known_stack_arg citadel-nope test >/dev/null; then
  fail "an unknown stack name resolved"
else
  pass "an unknown stack name is refused"
fi

echo "== validate_env (empty missing list) =="
vout=$( ( validate_env ) 2>&1 )
vrc=$?
if [ "$vrc" -eq 0 ]; then
  pass "returns 0 when every required variable is set"
else
  fail "returned $vrc: $vout"
fi
vout=$( ( unset CDK_DEFAULT_ACCOUNT; validate_env ) 2>&1 )
vrc=$?
case "$vout" in
  *"- CDK_DEFAULT_ACCOUNT"*)
    if [ "$vrc" -eq 1 ]; then pass "lists a missing variable and exits 1"; else fail "rc=$vrc"; fi ;;
  *) fail "missing variable not listed: $vout" ;;
esac

echo "== run_post_deploy_smoke (missing fixtures skip in test) =="
sout=$( ( unset SMOKE_USERNAME SMOKE_PASSWORD SMOKE_PROJECT_ID SMOKE_ECHO_WORKFLOW_ID; run_post_deploy_smoke ) 2>&1 )
src=$?
case "$sout" in
  *"Post-deploy smoke skipped: SMOKE_USERNAME SMOKE_PASSWORD SMOKE_PROJECT_ID SMOKE_ECHO_WORKFLOW_ID not set"*)
    if [ "$src" -eq 0 ]; then pass "skips with the missing names listed"; else fail "rc=$src"; fi ;;
  *) fail "unexpected output: $sout" ;;
esac

echo ""
echo "bash 3.2 results: $PASS passed, $FAIL failed"
[ "$FAIL" -eq 0 ]
