#!/bin/bash
# Citadel Deployment Script
#
# Synthesises the CDK app ONCE (cdk synth) into backend/cdk.out, then reuses
# that cloud assembly for diff, stack-coverage verification, and every
# per-stack deploy (via --app cdk.out). This avoids redundant synthesis passes
# — one per diff + one per stack — which previously dominated wall-clock time.
#
# Usage:
#   ./deploy.sh [options] [stack-name]
#
# Options:
#   --all                Deploy all stacks (default)
#   --backend-only       Deploy only backend stacks
#   --frontend-only      Deploy the frontend stack and its edge (CloudFront WAF) stack
#   --skip-frontend      Skip frontend build
#   --skip-backend       Skip backend build
#   --profile <name>     Use specific AWS profile
#   --dry-run            Preview changes without deploying (cdk diff only)
#   --no-verify          Skip post-deploy health checks and the post-deploy smoke
#   --allow-unbounded-roles
#                        Deploy the gateway and arbiter stacks although minted
#                        roles lack their permissions boundary (default: refuse)
#   --allow-unsnapshotted-mode-parameters
#                        Proceed although the diff deletes a governance or
#                        authz mode parameter whose value could not be read
#                        beforehand (default: refuse; --allow-deletions does
#                        not override it)
#   --allow-failed-stack-delete
#                        Delete a stack left in ROLLBACK_COMPLETE or DELETE_FAILED
#                        so it can be deployed again (default: refuse;
#                        --allow-deletions does not override it)
#   --admin-email <addr>  Admin email for initial user (overrides ADMIN_EMAIL env var)
#   --help               Show this help message
#
# Environment:
#   EXTERNAL_ID_LEGACY_CUTOFF    ISO date. Opt-in grace period for stored
#                                (tenant-chosen) external ids; passed to synth
#                                as -c externalIdLegacyCutoff. Unset = refused.
#   IMPORT_INVOKE_LEGACY_CUTOFF  ISO date. Opt-in grace period for imported
#                                agents with no vended credentials and no
#                                platform-target approval; passed to synth as
#                                -c importInvokeLegacyCutoff. Unset = refused.
#   SMOKE_USERNAME, SMOKE_PASSWORD, SMOKE_PROJECT_ID, SMOKE_ECHO_WORKFLOW_ID,
#   SMOKE_TOOL_ID                Fixtures for the post-deploy smoke
#                                (backend/scripts/smoke/README.md). The first
#                                four are operator-supplied; SMOKE_TOOL_ID is
#                                optional and defaults to smoke-echo-tool, the
#                                id the seeder registers. Missing in dev/test:
#                                the smoke is skipped with a warning and
#                                Citadel/Deploy SmokeSkipped=1 is published.
#                                Missing elsewhere: the run fails unless
#                                --no-verify.
#                                SMOKE_TIMEOUT_SECONDS caps the smoke
#                                (default 600).

set -euo pipefail

# --- Constants ---
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DEPLOY_LOG="${SCRIPT_DIR}/deploy-$(date +%Y%m%d-%H%M%S).log"
REQUIRED_VARS=("ENVIRONMENT" "CDK_DEFAULT_REGION" "CDK_DEFAULT_ACCOUNT")
# Every stack backend/bin/app.ts defines, in deploy (dependency) order,
# WITHOUT the -$ENVIRONMENT suffix. verify_stack_coverage checks this list
# against `npx cdk list` on every run and aborts on any mismatch, so a new
# stack added to bin/app.ts cannot be silently skipped by this script.
KNOWN_STACKS=(
  "citadel-backend"
  "citadel-projects"
  "citadel-registry"
  "citadel-services"
  "citadel-gateway"
  "citadel-governance"
  "citadel-arbiter"
  "citadel-telemetry"
  "citadel-edge"
  "citadel-frontend"
)

# --- Colors ---
GREEN='\033[0;32m'
BLUE='\033[0;34m'
YELLOW='\033[1;33m'
RED='\033[0;31m'
NC='\033[0m'

# --- Logging ---
log()     { echo -e "${BLUE}⚡${NC} $1" | tee -a "$DEPLOY_LOG"; }
ok()      { echo -e "${GREEN}✓${NC} $1"  | tee -a "$DEPLOY_LOG"; }
warn()    { echo -e "${YELLOW}⚠${NC} $1" | tee -a "$DEPLOY_LOG"; }
err()     { echo -e "${RED}✗${NC} $1"    | tee -a "$DEPLOY_LOG"; }
header()  { echo -e "\n==========================================" | tee -a "$DEPLOY_LOG"
            echo -e "$1" | tee -a "$DEPLOY_LOG"
            echo -e "==========================================\n" | tee -a "$DEPLOY_LOG"; }

# Captured `cdk diff` output (CIT-635). A file path, deliberately NOT exported.
CDK_DIFF_FILE=""
CDK_DIFF_RC=1

# --- Cleanup trap ---
cleanup() {
  local exit_code=$?
  if [ $exit_code -ne 0 ]; then
    err "Deployment failed (exit code: $exit_code). Log: $DEPLOY_LOG"
  fi
  # CIT-635: remove the captured cdk diff (see cdk_diff).
  if [ -n "${CDK_DIFF_FILE:-}" ]; then
    rm -f -- "$CDK_DIFF_FILE"
  fi
}
trap cleanup EXIT

# --- Parse .env safely ---
load_env() {
  local env_file="$1"
  if [ ! -f "$env_file" ]; then
    warn "$env_file not found — using shell environment"
    return
  fi
  log "Loading environment from $env_file..."
  while IFS= read -r line || [ -n "$line" ]; do
    # Skip empty lines and comments
    [[ -z "$line" || "$line" =~ ^[[:space:]]*# ]] && continue
    # Strip inline comments
    line="${line%%#*}"
    # Trim whitespace
    line="$(echo "$line" | xargs)"
    # Export if it looks like KEY=VALUE
    if [[ "$line" =~ ^([A-Za-z_][A-Za-z0-9_]*)=(.*)$ ]]; then
      local key="${BASH_REMATCH[1]}"
      local val="${BASH_REMATCH[2]}"
      # Honor caller's environment: only set vars that aren't already set.
      # This matches standard dotenv semantics (docker-compose, Next.js, etc.)
      # and lets `CDK_DOCKER=docker ./deploy.sh` override the .env default.
      if [ -z "${!key:-}" ]; then
        export "$key=$val"
      fi
    fi
  done < "$env_file"
}

# --- Validate required vars ---
validate_env() {
  local missing=()
  for var in ${REQUIRED_VARS[@]+"${REQUIRED_VARS[@]}"}; do
    if [ -z "${!var:-}" ]; then
      missing+=("$var")
    fi
  done
  if [ ${#missing[@]} -ne 0 ]; then
    err "Missing required environment variables:"
    printf '   - %s\n' ${missing[@]+"${missing[@]}"}
    exit 1
  fi
  # Ensure AWS SDK region vars match CDK_DEFAULT_REGION so the CLI config
  # file cannot silently override the target region.
  export AWS_DEFAULT_REGION="$CDK_DEFAULT_REGION"
  export AWS_REGION="$CDK_DEFAULT_REGION"

  ok "Environment: $ENVIRONMENT"
  ok "Account:     $CDK_DEFAULT_ACCOUNT"
  ok "Region:      $CDK_DEFAULT_REGION"
}

# --- Resolve FRONTEND_ORIGIN if unset (auto-discovery from frontend stack) ---
# TelemetryStack's cost API CORS policy needs the real frontend origin.
# On a fresh account, telemetry deploys BEFORE frontend (see deploy_all_stacks
# dependency comment below), so there may be no stack yet — that's expected,
# not an error. We proceed with a loud warning rather than failing, since
# bin/app.ts already has a non-throwing placeholder fallback for this exact
# case (finding d7d3dd61).
resolve_frontend_origin() {
  if [ -n "${FRONTEND_ORIGIN:-}" ]; then
    # Strip any trailing slash even when explicitly set, for consistency.
    FRONTEND_ORIGIN="${FRONTEND_ORIGIN%/}"
    export FRONTEND_ORIGIN
    ok "FRONTEND_ORIGIN: $FRONTEND_ORIGIN (from environment)"
    return 0
  fi

  local stack_name="citadel-frontend-${ENVIRONMENT}"
  local profile_flag=""
  [ -n "${AWS_PROFILE:-}" ] && profile_flag="--profile $AWS_PROFILE"

  log "FRONTEND_ORIGIN not set — resolving from $stack_name stack output..."
  local resolved
  resolved=$(aws cloudformation describe-stacks \
    --stack-name "$stack_name" \
    --region "$CDK_DEFAULT_REGION" \
    $profile_flag \
    --query 'Stacks[0].Outputs[?OutputKey==`FrontendUrl`].OutputValue' \
    --output text 2>/dev/null || echo "")

  if [ -z "$resolved" ] || [ "$resolved" = "None" ]; then
    warn "Could not resolve FRONTEND_ORIGIN from $stack_name (stack not deployed yet? fresh-account bootstrap: frontend deploys AFTER telemetry)."
    warn "Proceeding WITHOUT a real frontend origin — browser CORS on the cost API will stay BLOCKED until telemetry is redeployed with FRONTEND_ORIGIN set."
    warn "Once the frontend stack exists, redeploy telemetry with, e.g.:"
    warn "  FRONTEND_ORIGIN=\$(aws cloudformation describe-stacks --stack-name $stack_name --region $CDK_DEFAULT_REGION $profile_flag --query 'Stacks[0].Outputs[?OutputKey==\`FrontendUrl\`].OutputValue' --output text) ./deploy.sh citadel-telemetry-${ENVIRONMENT}"
    return 0
  fi

  resolved="${resolved%/}"
  export FRONTEND_ORIGIN="$resolved"
  ok "FRONTEND_ORIGIN resolved from $stack_name: $FRONTEND_ORIGIN"
}


capture_git_info() {
  GIT_SHA=$(git rev-parse --short HEAD 2>/dev/null || echo "unknown")
  # Full 40-char sha for the GitSha stack tag (CIT-215): `git merge-base
  # --is-ancestor <fix> <sha>` needs an unambiguous object name, and a short
  # sha can become ambiguous as the repo grows.
  GIT_FULL_SHA=$(git rev-parse HEAD 2>/dev/null || echo "unknown")
  GIT_BRANCH=$(git rev-parse --abbrev-ref HEAD 2>/dev/null || echo "unknown")
  GIT_DIRTY=$(git diff --quiet 2>/dev/null && echo "clean" || echo "dirty")
  export GIT_SHA GIT_FULL_SHA GIT_BRANCH GIT_DIRTY
  ok "Git: $GIT_BRANCH@$GIT_SHA ($GIT_DIRTY)"
}

# --- CDK provenance context (CIT-215) ---
# Every cdk invocation (deploy / diff / list) gets the resolved git sha and
# ref as CDK context so bin/app.ts can tag every stack with GitSha/GitRef.
# `--context` is used (not env) so the value is part of the cdk command line
# in the deploy log. Falls back to "unknown" so a clone without git history
# still deploys — bin/app.ts applies the same fallback and never fails synth.
cdk_provenance_context() {
  echo "--context gitSha=${GIT_FULL_SHA:-unknown} --context gitRef=${GIT_BRANCH:-unknown}"
}

# --- Legacy cutoff grace periods ---
# The backend refuses legacy external ids and default-credential import invokes
# unless a grace period is opted into with an ISO date. The date reaches the
# Lambdas through CDK context, which is baked at synth, so it is passed only
# there and only when the operator set the environment variable:
#   EXTERNAL_ID_LEGACY_CUTOFF  -> -c externalIdLegacyCutoff
#   IMPORT_INVOKE_LEGACY_CUTOFF -> -c importInvokeLegacyCutoff
# Unset or blank adds nothing, so the safe default (refuse) holds. The value is
# restricted to ISO-date characters because cdk_synth_once builds its command
# as a string; CDK itself still fails the synth on a value that is not a date.
# Sets LEGACY_CUTOFF_CONTEXT (global) and returns 1 on a malformed value.
LEGACY_CUTOFF_CONTEXT=""
build_legacy_cutoff_context() {
  LEGACY_CUTOFF_CONTEXT=""
  local pair var key value
  for pair in \
    "EXTERNAL_ID_LEGACY_CUTOFF:externalIdLegacyCutoff" \
    "IMPORT_INVOKE_LEGACY_CUTOFF:importInvokeLegacyCutoff"; do
    var="${pair%%:*}"
    key="${pair#*:}"
    value="${!var:-}"
    # trim surrounding whitespace; a blank value means "not set"
    value="${value#"${value%%[![:space:]]*}"}"
    value="${value%"${value##*[![:space:]]}"}"
    [ -z "$value" ] && continue
    if [[ ! "$value" =~ ^[0-9A-Za-z:.+-]+$ ]]; then
      err "$var must be an ISO date such as 2027-03-01T00:00:00Z (got an unusable value)"
      return 1
    fi
    warn "Legacy grace period on: $var=$value (legacy records are accepted until then)"
    LEGACY_CUTOFF_CONTEXT="$LEGACY_CUTOFF_CONTEXT -c $key=$value"
  done
  return 0
}

# --- CDK synth once (perf: avoid redundant synthesis) ---
# Synthesises the entire CDK app into backend/cdk.out ONCE. Every subsequent
# cdk invocation (diff, list, deploy) passes `--app cdk.out` to reuse the
# assembly, skipping re-synthesis. Context flags (-c adminEmail, provenance)
# are baked in at synth time and MUST NOT be repeated on consumer commands
# (they would trigger implicit re-synthesis or conflict with the assembly).
cdk_synth_once() {
  header "CDK Synth (one-time)"
  pushd backend > /dev/null

  # Remove a stale assembly so an old cdk.out can never be deployed.
  rm -rf cdk.out

  local synth_cmd="npx cdk synth --quiet"
  [ -n "${AWS_PROFILE:-}" ] && synth_cmd="$synth_cmd --profile $AWS_PROFILE"
  synth_cmd="$synth_cmd $(cdk_provenance_context)"
  local admin_email="${ADMIN_EMAIL_ARG:-${ADMIN_EMAIL:-}}"
  [ -n "$admin_email" ] && synth_cmd="$synth_cmd -c adminEmail=$admin_email"
  if ! build_legacy_cutoff_context; then
    popd > /dev/null
    exit 1
  fi
  synth_cmd="$synth_cmd$LEGACY_CUTOFF_CONTEXT"

  log "Running: $synth_cmd"
  local synth_output
  local synth_rc=0
  synth_output=$($synth_cmd 2>&1) || synth_rc=$?
  echo "$synth_output" | tee -a "$DEPLOY_LOG"

  if [ $synth_rc -ne 0 ]; then
    # Classify exactly like a deploy failure — deterministic client-side
    # errors (missing binary, TS errors, subprocess crash) fail fast.
    local classification
    classification=$(classify_deploy_failure "$synth_output")
    if [[ "$classification" == fail-fast:* ]]; then
      err "cdk synth failed with a deterministic error — aborting."
      err "Root cause: ${classification#fail-fast:}"
    else
      err "cdk synth failed (exit $synth_rc). See $DEPLOY_LOG"
    fi
    popd > /dev/null
    exit 1
  fi

  ok "CDK cloud assembly written to backend/cdk.out"
  popd > /dev/null
}

# --- Build frontend ---
build_frontend() {
  log "Building frontend..."
  pushd frontend > /dev/null
  npm ci --prefer-offline 2>&1 | tail -1
  npm run build 2>&1 | tee -a "$DEPLOY_LOG"
  # Record build manifest (file listing with hashes)
  find build -type f -exec md5sum {} \; | sort > build/.manifest
  local file_count
  file_count=$(wc -l < build/.manifest | tr -d ' ')
  ok "Frontend build complete ($file_count files)"
  popd > /dev/null
}

# --- Build backend ---
build_backend() {
  log "Building backend TypeScript..."
  pushd backend > /dev/null
  npm ci --prefer-offline 2>&1 | tail -1
  npm run build 2>&1 | tee -a "$DEPLOY_LOG"
  ok "Backend TypeScript build complete"

  log "Building Lambda bundles..."
  npm run build:lambda 2>&1 | tee -a "$DEPLOY_LOG"
  ok "Lambda bundles complete"
  popd > /dev/null
}

# --- CDK diff (preview) ---
cdk_diff() {
  log "Running cdk diff..."
  pushd backend > /dev/null
  local diff_cmd="npx cdk diff --app cdk.out"
  [ -n "${AWS_PROFILE:-}" ] && diff_cmd="$diff_cmd --profile $AWS_PROFILE"
  # Context flags are baked into the assembly at synth time — do NOT repeat
  # them here (they would trigger implicit re-synthesis or conflict).
  #
  # cdk diff stays non-blocking by design (it's a preview, not a gate) —
  # but a failure is now named instead of silently swallowed by `|| true`.
  # Note: --all is intentionally NOT passed; it is not a supported cdk diff
  # flag (cdk diff diffs all stacks in the app by default with no args).
  #
  # CIT-635: the diff goes to a file, never into the environment. A real diff
  # is hundreds of KB, and Linux caps one environment string at 128 KB
  # (MAX_ARG_STRLEN), so an exported copy makes every later external command
  # (tee, grep, sed, ...) fail with E2BIG "Argument list too long".
  # CDK_DIFF_FILE and CDK_DIFF_RC are plain shell variables: never export them,
  # and never pass the diff text as an argument to an external program.
  local diff_rc=0
  [ -z "$CDK_DIFF_FILE" ] || rm -f -- "$CDK_DIFF_FILE"
  CDK_DIFF_FILE=$(mktemp "${TMPDIR:-/tmp}/deploy-cdk-diff.XXXXXX")
  $diff_cmd > "$CDK_DIFF_FILE" 2>&1 || diff_rc=$?
  tee -a "$DEPLOY_LOG" < "$CDK_DIFF_FILE"
  if [ $diff_rc -ne 0 ]; then
    local last_error
    last_error=$(grep -v '^[[:space:]]*$' "$CDK_DIFF_FILE" | tail -1)
    warn "cdk diff unavailable: $last_error"
  fi
  # Expose the captured diff to the gates (finding 9c92a738): the main flow
  # reads the SAME diff text back with cdk_diff_text, without re-invoking cdk.
  # CDK_DIFF_RC=0 means the diff succeeded and its output can be trusted;
  # non-zero means the gate must fail closed.
  CDK_DIFF_RC="$diff_rc"
  popd > /dev/null
}

# Prints the diff captured by cdk_diff (empty when none was captured). Callers
# pass it to deploy.sh's own functions, which are not exec'd, so a large diff is
# never an argument of an external program. Trailing newlines are dropped.
cdk_diff_text() {
  if [ -n "${CDK_DIFF_FILE:-}" ] && [ -f "$CDK_DIFF_FILE" ]; then
    cat -- "$CDK_DIFF_FILE"
  fi
}

# --- Recurrence guard: script stack list vs `cdk list` ---
# Compares KNOWN_STACKS (suffixed with -$ENVIRONMENT) against the stacks CDK
# actually synthesizes from backend/bin/app.ts. Fails LOUDLY on any mismatch
# in either direction, so a 10th stack added to bin/app.ts (or one removed)
# cannot be silently skipped by this script's hardcoded deploy order.
verify_stack_coverage() {
  log "Verifying deploy.sh stack coverage against 'cdk list'..."
  pushd backend > /dev/null
  local list_cmd="npx cdk list --app cdk.out"
  [ -n "${AWS_PROFILE:-}" ] && list_cmd="$list_cmd --profile $AWS_PROFILE"
  # Context flags are baked into the assembly at synth time — do NOT repeat them.

  local cdk_stacks
  if ! cdk_stacks=$($list_cmd 2>>"$DEPLOY_LOG"); then
    popd > /dev/null
    err "'npx cdk list' failed — cannot verify stack coverage. See $DEPLOY_LOG"
    exit 1
  fi
  popd > /dev/null

  local expected=()
  local stack
  for stack in ${KNOWN_STACKS[@]+"${KNOWN_STACKS[@]}"}; do
    expected+=("${stack}-${ENVIRONMENT}")
  done

  local mismatches=()
  # Direction 1: stack in cdk app but not in this script → would be skipped
  while IFS= read -r stack; do
    [ -z "$stack" ] && continue
    if [[ ! " ${expected[*]-} " =~ " ${stack} " ]]; then
      mismatches+=("'$stack' is defined in backend/bin/app.ts but MISSING from deploy.sh KNOWN_STACKS — it would be silently skipped")
    fi
  done <<< "$cdk_stacks"
  # Direction 2: stack in this script but not in cdk app → stale entry
  for stack in ${expected[@]+"${expected[@]}"}; do
    if ! grep -Fxq "$stack" <<< "$cdk_stacks"; then
      mismatches+=("'$stack' is listed in deploy.sh KNOWN_STACKS but NOT defined in backend/bin/app.ts — stale entry")
    fi
  done

  if [ ${#mismatches[@]} -ne 0 ]; then
    err "Stack coverage mismatch between deploy.sh and 'cdk list':"
    printf '   - %s\n' ${mismatches[@]+"${mismatches[@]}"} | tee -a "$DEPLOY_LOG"
    err "Update KNOWN_STACKS and deploy_all_stacks/--backend-only in deploy.sh to match backend/bin/app.ts"
    exit 1
  fi
  ok "Stack coverage verified (${#expected[@]} stacks match 'cdk list')"
}

# --- Check whether the API-key HMAC pepper SSM parameter exists ---
# Returns 0 if the parameter exists, 1 if it does NOT exist (ParameterNotFound
# specifically), and aborts the whole deploy for any other failure (expired
# credentials, AccessDenied, wrong region, throttling, etc.) since those are
# NOT evidence of absence and must never be treated as "go ahead and create
# a new pepper". Sets PEPPER_CHECK_STDERR as a side channel for the caller.
check_api_key_pepper_exists() {
  local param_name="$1"
  local profile_flag="$2"
  local stderr_output
  local rc=0

  stderr_output=$(aws ssm get-parameter \
    --name "$param_name" \
    --region "$CDK_DEFAULT_REGION" \
    $profile_flag \
    2>&1 >/dev/null) || rc=$?

  PEPPER_CHECK_STDERR="$stderr_output"
  return $rc
}

# --- Ensure the API-key HMAC pepper SSM parameter exists (idempotent) ---
# Never overwrites an existing parameter and never echoes the value.
ensure_api_key_pepper() {
  local param_name="/citadel/${ENVIRONMENT}/app-api-key-pepper"
  local profile_flag=""
  [ -n "${AWS_PROFILE:-}" ] && profile_flag="--profile $AWS_PROFILE"

  log "Checking API-key HMAC pepper SSM parameter..."

  local PEPPER_CHECK_STDERR=""
  if check_api_key_pepper_exists "$param_name" "$profile_flag"; then
    ok "API-key HMAC pepper already exists at $param_name"
    return 0
  fi

  # The get-parameter call failed. Only a ParameterNotFound error means the
  # pepper genuinely does not exist yet — every other failure (expired/invalid
  # credentials, AccessDenied, unauthorized, wrong region, throttling, etc.)
  # must abort the deploy rather than being treated as "not found", since
  # silently falling through to generate-and-store on those errors would let
  # a credentials/permission/region problem masquerade as a first-run bootstrap.
  if ! echo "$PEPPER_CHECK_STDERR" | grep -q "ParameterNotFound"; then
    err "Could not verify API-key HMAC pepper at $param_name — aborting deploy."
    if echo "$PEPPER_CHECK_STDERR" | grep -qiE "ExpiredToken|InvalidClientTokenId|UnrecognizedClientException|could not be found|Unable to locate credentials|You need to authenticate|Midway"; then
      err "Cause: AWS credentials appear to be missing or expired. Re-authenticate and retry."
    elif echo "$PEPPER_CHECK_STDERR" | grep -qiE "AccessDenied|not authorized|UnauthorizedOperation"; then
      err "Cause: AccessDenied — the current identity lacks ssm:GetParameter on $param_name."
    elif echo "$PEPPER_CHECK_STDERR" | grep -qiE "could not connect to the endpoint|InvalidRegion|is not a valid region"; then
      err "Cause: region error — check CDK_DEFAULT_REGION/AWS_DEFAULT_REGION ($CDK_DEFAULT_REGION)."
    else
      err "Cause: unrecognized error from aws ssm get-parameter (see below)."
    fi
    err "aws ssm get-parameter said: $PEPPER_CHECK_STDERR"
    exit 1
  fi

  log "API-key HMAC pepper not found — generating and storing a new SecureString..."
  local pepper_value
  pepper_value=$(openssl rand -base64 32)
  # NOTE: --overwrite is deliberately ABSENT here. This is a safety property,
  # not an oversight: overwriting the pepper would invalidate every existing
  # API-key HMAC hash (see backend api-key-hash.ts consumers), silently
  # locking out every issued API key. Never add --overwrite to this call
  # outside of an explicit, confirmed key-rotation procedure.
  aws ssm put-parameter \
    --name "$param_name" \
    --type SecureString \
    --value "$pepper_value" \
    --description "HMAC pepper for Agent App API key hashing (${ENVIRONMENT})" \
    --region "$CDK_DEFAULT_REGION" \
    $profile_flag \
    >/dev/null
  unset pepper_value
  ok "API-key HMAC pepper created at $param_name"
}

# --- Mode parameter snapshot (CIT-610) ---
# The create-only seed migration (CIT-558) removes the CloudFormation-managed
# copy of the governance and live-membership mode parameters on the first
# deploy that carries the seed, and the role gate parameter followed the same
# path. The values are the operator's, so deploy.sh reads them BEFORE the
# deploy, writes them to deployment-mode-parameters.json (gitignored by the
# `deployment-*.json` rule, uploaded as an artifact by deploy.yml) and prints
# the exact command that restores each one. It NEVER writes a parameter: the
# values are not secrets, and restoring one stays the operator's call.
MODE_SNAPSHOT_FILE="deployment-mode-parameters.json"
MODE_SNAPSHOT_WRITTEN=false
MODE_PARAM_NAMES=()
MODE_PARAM_IDS=()
MODE_PARAM_STATUS=()    # present | absent | error
MODE_PARAM_VALUES=()
MODE_PARAM_MESSAGES=()

# name|logical id of the CloudFormation-managed resource the seed replaced.
mode_parameter_specs() {
  printf '%s\n' \
    "/citadel/governance/enforce/${ENVIRONMENT}|GovernanceEnforceParam" \
    "/citadel/governance/effective_at/${ENVIRONMENT}|GovernanceEffectiveAtParam" \
    "/citadel/authz/live-membership/${ENVIRONMENT}|LiveMembershipModeParam" \
    "/citadel/authz/role-gate/${ENVIRONMENT}|RoleGateModeParam"
}

# Quotes a value for a POSIX shell: 'it'\''s'.
shell_single_quote() {
  local value="$1" quote="'" escaped="'\\''"
  printf "'%s'" "${value//$quote/$escaped}"
}

# The command that restores one parameter, with its value quoted.
mode_restore_command() {
  local name="$1" value="$2"
  printf 'aws ssm put-parameter --name %s --type String --value %s --overwrite --region %s%s' \
    "$name" "$(shell_single_quote "$value")" "$CDK_DEFAULT_REGION" "${AWS_PROFILE:+ --profile $AWS_PROFILE}"
}

# Sets MODE_SNAP_VALUE and returns 0 when the snapshot holds a value for <name>.
mode_snapshot_lookup() {
  local name="$1" i
  MODE_SNAP_VALUE=""
  for ((i = 0; i < ${#MODE_PARAM_NAMES[@]}; i++)); do
    if [ "${MODE_PARAM_NAMES[$i]}" = "$name" ] && [ "${MODE_PARAM_STATUS[$i]}" = "present" ]; then
      MODE_SNAP_VALUE="${MODE_PARAM_VALUES[$i]}"
      return 0
    fi
  done
  return 1
}

# The snapshot is taken when the run can migrate a mode parameter: all and
# backend deploys, and a single-stack deploy of the backend or governance stack.
mode_snapshot_in_scope() {
  case "${DEPLOY_MODE:-all}" in
    all|backend) return 0 ;;
    single)
      case "${STACK_NAME:-}" in
        citadel-backend-*|citadel-governance-*) return 0 ;;
      esac
      ;;
  esac
  return 1
}

# Reads the four mode parameters, writes $MODE_SNAPSHOT_FILE and prints a
# restore command per present parameter. A parameter ends present(value),
# absent (ParameterNotFound) or error(message). Errors are warnings here;
# check_mode_parameter_deletions turns one into a refusal when the diff deletes
# that parameter. Always returns 0.
snapshot_mode_parameters() {
  local profile_flag=""
  [ -n "${AWS_PROFILE:-}" ] && profile_flag="--profile $AWS_PROFILE"

  MODE_PARAM_NAMES=()
  MODE_PARAM_IDS=()
  MODE_PARAM_STATUS=()
  MODE_PARAM_VALUES=()
  MODE_PARAM_MESSAGES=()
  MODE_SNAPSHOT_WRITTEN=false

  log "Recording the mode parameters before the deploy..."

  local errfile
  errfile=$(mktemp "${TMPDIR:-/tmp}/deploy-mode-snapshot-stderr.XXXXXX")
  local name id value rc stderr_output status message
  while IFS='|' read -r name id; do
    rc=0
    value=$(aws ssm get-parameter \
      --name "$name" \
      --region "$CDK_DEFAULT_REGION" \
      $profile_flag \
      --query Parameter.Value --output text 2>"$errfile") || rc=$?
    stderr_output=$(tr '\n' ' ' < "$errfile")
    message=""
    if [ $rc -eq 0 ]; then
      status="present"
    elif echo "$stderr_output" | grep -q "ParameterNotFound"; then
      status="absent"
      value=""
    else
      status="error"
      value=""
      message="$stderr_output"
    fi
    MODE_PARAM_NAMES+=("$name")
    MODE_PARAM_IDS+=("$id")
    MODE_PARAM_STATUS+=("$status")
    MODE_PARAM_VALUES+=("$value")
    MODE_PARAM_MESSAGES+=("$message")
  done < <(mode_parameter_specs)
  rm -f "$errfile"

  local i
  for ((i = 0; i < ${#MODE_PARAM_NAMES[@]}; i++)); do
    case "${MODE_PARAM_STATUS[$i]}" in
      present)
        ok "Recorded ${MODE_PARAM_NAMES[$i]}"
        log "  restore: $(mode_restore_command "${MODE_PARAM_NAMES[$i]}" "${MODE_PARAM_VALUES[$i]}")"
        ;;
      absent)
        log "Mode parameter ${MODE_PARAM_NAMES[$i]} is absent before the deploy (nothing to restore)"
        ;;
      *)
        warn "Could not record mode parameter ${MODE_PARAM_NAMES[$i]} before the deploy: ${MODE_PARAM_MESSAGES[$i]}"
        ;;
    esac
  done

  local args=()
  for ((i = 0; i < ${#MODE_PARAM_NAMES[@]}; i++)); do
    args+=("${MODE_PARAM_NAMES[$i]}" "${MODE_PARAM_STATUS[$i]}" "${MODE_PARAM_VALUES[$i]}" "${MODE_PARAM_MESSAGES[$i]}")
  done
  if python3 - "$MODE_SNAPSHOT_FILE" "$ENVIRONMENT" "$CDK_DEFAULT_REGION" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" ${args[@]+"${args[@]}"} <<'PY'
import json, sys
path, environment, region, timestamp = sys.argv[1:5]
rest = sys.argv[5:]
parameters = []
for i in range(0, len(rest), 4):
    name, status, value, message = rest[i:i + 4]
    entry = {"name": name, "status": status}
    if status == "present":
        entry["value"] = value
    if status == "error":
        entry["error"] = message
    parameters.append(entry)
with open(path, "w") as f:
    json.dump({"environment": environment, "region": region, "timestamp": timestamp, "parameters": parameters}, f, indent=2)
    f.write("\n")
PY
  then
    MODE_SNAPSHOT_WRITTEN=true
    ok "Mode parameter snapshot written to $MODE_SNAPSHOT_FILE (gitignored)"
  else
    warn "Could not write $MODE_SNAPSHOT_FILE; the restore commands above are the only record"
  fi
  return 0
}

# Fail-closed rule (CIT-610, D1). When the cdk diff deletes a mode parameter
# (a column-1 `[-] AWS::SSM::Parameter` block that carries its logical id or its
# name) and the snapshot could not read that parameter (error, not absent), the
# value would be lost, so REFUSE. --allow-deletions does not override this;
# --allow-unsnapshotted-mode-parameters does. Args: <diff_text> <allow:true|false>
check_mode_parameter_deletions() {
  local diff_text="$1"
  local allow="${2:-false}"
  [ "${#MODE_PARAM_NAMES[@]}" -gt 0 ] || return 0

  # One line per deleted AWS::SSM::Parameter block: the header plus its
  # indented property lines, so the name is found when the diff prints it.
  local blocks
  blocks=$(printf '%s\n' "$diff_text" \
    | sed -E 's/\x1b\[[0-9;]*[mK]//g' \
    | awk '
        /^[^ \t]/ {
          if (blk != "") print blk
          blk = ""
          if ($0 ~ /^\[-\][ \t]+AWS::SSM::Parameter([ \t]|$)/) blk = $0
          next
        }
        { if (blk != "") blk = blk " " $0 }
        END { if (blk != "") print blk }')
  [ -n "$blocks" ] || return 0

  local i name id refused=false
  for ((i = 0; i < ${#MODE_PARAM_NAMES[@]}; i++)); do
    [ "${MODE_PARAM_STATUS[$i]}" = "error" ] || continue
    name="${MODE_PARAM_NAMES[$i]}"
    id="${MODE_PARAM_IDS[$i]}"
    if grep -qE "AWS::SSM::Parameter[[:space:]]+${id}" <<< "$blocks" || grep -qFw -- "$name" <<< "$blocks"; then
      err "Mode parameter gate: this deploy DELETES $name and its value could not be recorded beforehand (${MODE_PARAM_MESSAGES[$i]})."
      refused=true
    fi
  done
  [ "$refused" = true ] || return 0

  if [ "$allow" = "true" ]; then
    warn "--allow-unsnapshotted-mode-parameters supplied: proceeding although a deleted mode parameter was not recorded."
    return 0
  fi
  err "Refusing. Grant ssm:GetParameter on the parameter and re-run, or record its value yourself and re-run with --allow-unsnapshotted-mode-parameters."
  err "--allow-deletions does NOT override this gate."
  return 1
}

# --- Warn when the role gate mode parameter is missing after a deploy ---
# The role gate (backend/src/utils/role-gate-mode.ts) reads
# /citadel/authz/role-gate/<env> and fails closed to 'strict' when it cannot,
# refusing writes from roles without the permission. CDK seeds the parameter
# only when absent, and a migration deploy can remove it (docs/RUNBOOKS.md,
# "Role gate: flip to strict, roll back and metrics"). This check is read-only
# (ssm get-parameter): it NEVER writes the parameter, because the right value
# is the operator's call. It always returns 0 so a warning cannot fail a
# deploy that already finished.
warn_if_role_gate_parameter_missing() {
  local param_name="/citadel/authz/role-gate/${ENVIRONMENT}"
  local profile_flag=""
  [ -n "${AWS_PROFILE:-}" ] && profile_flag="--profile $AWS_PROFILE"

  log "Checking role gate mode parameter..."

  local stderr_output
  local rc=0
  stderr_output=$(aws ssm get-parameter \
    --name "$param_name" \
    --region "$CDK_DEFAULT_REGION" \
    $profile_flag \
    2>&1 >/dev/null) || rc=$?

  if [ $rc -eq 0 ]; then
    ok "Role gate mode parameter present at $param_name"
    return 0
  fi

  if echo "$stderr_output" | grep -q "ParameterNotFound"; then
    warn "Role gate mode parameter $param_name is MISSING. Every role gate reads 'strict' and refuses writes from roles without the permission until it exists."
    if mode_snapshot_lookup "$param_name"; then
      warn "Restore it with the value deploy.sh recorded before this deploy ($MODE_SNAPSHOT_FILE):"
      warn "  $(mode_restore_command "$param_name" "$MODE_SNAP_VALUE")"
    else
      warn "Restore it with the value recorded before the deploy (shadow is the seed value for a new environment):"
      warn "  aws ssm put-parameter --name $param_name --type String --value shadow --region $CDK_DEFAULT_REGION${profile_flag:+ $profile_flag}"
    fi
    warn "See docs/RUNBOOKS.md, citadel-role-gate-mode-unresolved."
    return 0
  fi

  warn "Could not verify role gate mode parameter $param_name: $stderr_output"
  return 0
}

# --- Warn when a governance or live-membership mode parameter is missing ---
# CIT-558. /citadel/governance/enforce/<env>, /citadel/governance/effective_at/<env>
# and /citadel/authz/live-membership/<env> are operator-owned: setGovernanceMode
# and `aws ssm put-parameter --overwrite` write them. CDK seeds each one only
# when absent (a create-only seed, like the role gate), so a deploy never
# rewrites an operator's value. The first deploy that moves a parameter from a
# CloudFormation-managed resource to the seed has one side effect: the seed
# finds the parameter and skips, and CloudFormation then deletes the managed
# copy because the resource left the template. The parameter is missing until
# the operator restores it. Record the three values BEFORE that deploy (docs/RUNBOOKS.md,
# "Mode parameters after a deploy"). Like the role gate check this is read-only
# (ssm get-parameter): it NEVER writes a parameter, because the value is the
# operator's call, and it always returns 0 so a warning cannot fail a deploy
# that already finished.
warn_if_governance_mode_parameters_missing() {
  local profile_flag=""
  [ -n "${AWS_PROFILE:-}" ] && profile_flag="--profile $AWS_PROFILE"

  log "Checking governance and live-membership mode parameters..."

  # name|restore value|what a missing parameter does
  local specs=(
    "/citadel/governance/enforce/${ENVIRONMENT}|<value recorded before the deploy>|every governance gate reads 'strict' and can refuse dispatches until it exists"
    "/citadel/governance/effective_at/${ENVIRONMENT}|<value recorded before the deploy>|it reads as no cutoff, so every project counts as grandfathered and the newer governance gates apply to none"
    "/citadel/authz/live-membership/${ENVIRONMENT}|shadow|the live-membership check reads 'shadow' (logged, not enforced), so a 'strict' flip stops applying"
  )
  local spec param_name restore_value consequence stderr_output rc
  for spec in ${specs[@]+"${specs[@]}"}; do
    IFS='|' read -r param_name restore_value consequence <<<"$spec"
    rc=0
    stderr_output=$(aws ssm get-parameter \
      --name "$param_name" \
      --region "$CDK_DEFAULT_REGION" \
      $profile_flag \
      2>&1 >/dev/null) || rc=$?

    if [ $rc -eq 0 ]; then
      ok "Mode parameter present at $param_name"
      continue
    fi

    if echo "$stderr_output" | grep -q "ParameterNotFound"; then
      warn "Mode parameter $param_name is MISSING: $consequence."
      if mode_snapshot_lookup "$param_name"; then
        warn "If this is the first deploy that moved it to a create-only seed, CloudFormation deleted its managed copy after the seed skipped. Restore it with the value deploy.sh recorded before this deploy ($MODE_SNAPSHOT_FILE):"
        warn "  $(mode_restore_command "$param_name" "$MODE_SNAP_VALUE")"
      else
        warn "If this is the first deploy that moved it to a create-only seed, CloudFormation deleted its managed copy after the seed skipped. Restore it with the value you recorded before the deploy:"
        warn "  aws ssm put-parameter --name $param_name --type String --value $restore_value --region $CDK_DEFAULT_REGION${profile_flag:+ $profile_flag}"
      fi
      warn "See docs/RUNBOOKS.md, \"Mode parameters after a deploy\"."
      continue
    fi

    warn "Could not verify mode parameter $param_name: $stderr_output"
  done
  return 0
}

# --- Warn when shadow or strict has no grandfathering cutoff (G27) ---
# A mode flipped outside setGovernanceMode (for example aws ssm put-parameter on
# /citadel/governance/enforce/<env>) does not stamp
# /citadel/governance/effective_at/<env>. With `shadow` or `strict` and an
# absent, empty or seeded `__EMPTY__` cutoff nothing is grandfathered, and the
# TypeScript project phase gates C3, C7 and C10 reject a non-grandfathered
# project in every mode (they are not mode-aware). This prints the parameter
# and the stamping commands. Skips when the mode is permissive or absent (the
# missing-parameter check above already reports an absent enforce parameter).
# Read-only (ssm get-parameter): it NEVER writes a parameter, because the
# cutoff instant is the operator's call, and it always returns 0 so a warning
# cannot fail a deploy that already finished.
warn_if_cutoff_missing() {
  local profile_flag=""
  [ -n "${AWS_PROFILE:-}" ] && profile_flag="--profile $AWS_PROFILE"
  local enforce_param="/citadel/governance/enforce/${ENVIRONMENT}"
  local cutoff_param="/citadel/governance/effective_at/${ENVIRONMENT}"
  local mode cutoff stderr_file stderr_output rc

  log "Checking the governance grandfathering cutoff..."

  stderr_file=$(mktemp)
  rc=0
  mode=$(aws ssm get-parameter \
    --name "$enforce_param" \
    --region "$CDK_DEFAULT_REGION" \
    $profile_flag \
    --query Parameter.Value --output text \
    2>"$stderr_file") || rc=$?
  stderr_output=$(cat "$stderr_file" 2>/dev/null || true)
  rm -f "$stderr_file"
  if [ $rc -ne 0 ]; then
    if ! echo "$stderr_output" | grep -q "ParameterNotFound"; then
      warn "Could not verify the grandfathering cutoff: reading $enforce_param failed: ${stderr_output:-aws exited $rc}"
    fi
    return 0
  fi
  mode=$(printf '%s' "$mode" | tr '[:upper:]' '[:lower:]' | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//')
  case "$mode" in
    shadow|strict) ;;
    *) return 0 ;;
  esac

  stderr_file=$(mktemp)
  rc=0
  cutoff=$(aws ssm get-parameter \
    --name "$cutoff_param" \
    --region "$CDK_DEFAULT_REGION" \
    $profile_flag \
    --query Parameter.Value --output text \
    2>"$stderr_file") || rc=$?
  stderr_output=$(cat "$stderr_file" 2>/dev/null || true)
  rm -f "$stderr_file"
  if [ $rc -ne 0 ]; then
    if echo "$stderr_output" | grep -q "ParameterNotFound"; then
      cutoff=""
    else
      warn "Could not verify the grandfathering cutoff: reading $cutoff_param failed: ${stderr_output:-aws exited $rc}"
      return 0
    fi
  fi
  cutoff=$(printf '%s' "$cutoff" | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//')

  if [ -z "$cutoff" ] || [ "$cutoff" = "__EMPTY__" ]; then
    warn "Governance enforce is '$mode' but $cutoff_param is absent or __EMPTY__: no project is grandfathered, and the project phase gates C3, C7 and C10 reject a non-grandfathered project in every mode."
    warn "Stamp the cutoff with the setGovernanceMode mutation (Governance UI, Rollout page; it stamps a cutoff that is still __EMPTY__), or:"
    warn "  aws ssm put-parameter --name $cutoff_param --type String --value <ISO timestamp, for example $(date -u +%Y-%m-%dT%H:%M:%SZ)> --overwrite --region $CDK_DEFAULT_REGION${profile_flag:+ $profile_flag}"
    warn "See docs/RUNBOOKS.md#governance-cutoff-missing."
  else
    ok "Grandfathering cutoff present at $cutoff_param"
  fi
  return 0
}

# --- Is this environment production-like? (bash twin of the shared classifier) ---
# Parity: backend/lib/environment-class.ts, classifyEnvironment (ADR 0002,
# docs/adr/0002-shared-environment-classifier.md). Keep the two in step.
#   - ENVIRONMENT_CLASS=production|development (trimmed) overrides the name rule.
#   - Otherwise, after trim and lowercase, production means the name STARTS
#     with staging, stage, preprod, pre-prod, production, prod or prd and that
#     token is followed by the end of the name, '-', '_', '.' or a digit.
# Differences from the TypeScript: an ambiguous name (product-demo, prodeu,
# stager) makes the TypeScript throw, and the synth refuses it before a deploy
# gets this far, so here it counts as not production-like. An invalid
# ENVIRONMENT_CLASS also throws there; here it is ignored and the name rule
# applies. Returns 0 for production-like, 1 otherwise. Pure: no AWS calls.
is_production_like_environment() {
  local name override
  name=$(printf '%s' "${1:-}" | tr '[:upper:]' '[:lower:]' | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//')
  override=$(printf '%s' "${ENVIRONMENT_CLASS:-}" | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//')
  case "$override" in
    production) return 0 ;;
    development) return 1 ;;
  esac
  [[ "$name" =~ ^(staging|stage|preprod|pre-prod|production|prod|prd)($|[-_.0-9]) ]]
}

# --- Warn when a go-live mode parameter still reads shadow or permissive ---
# N7. A production-like environment is seeded `shadow` for three parameters:
# /citadel/governance/enforce/<env>, /citadel/authz/role-gate/<env> and
# /citadel/authz/live-membership/<env>, and for a fourth, the release gate
# /citadel/governance/release-gate/<env> (CIT-734), unless its name starts
# with `prod` (seeded `strict`). Nothing else tells an operator that a
# go-live left one of them in shadow, so this prints one warning per parameter
# whose value is `shadow` or `permissive` and names the checklist
# (docs/GOVERNANCE_ROLLOUT_RUNBOOK.md, "The four mode parameters"). A
# deliberate shadow still warns: the warning is a reminder to record the
# decision, not a verdict. Skips (no AWS call) outside production-like
# environments. Read-only (ssm get-parameter): it NEVER writes a parameter and
# it always returns 0, so a warning cannot fail a deploy that already finished.
warn_if_modes_still_shadow() {
  is_production_like_environment "${ENVIRONMENT:-}" || return 0

  local profile_flag=""
  [ -n "${AWS_PROFILE:-}" ] && profile_flag="--profile $AWS_PROFILE"
  local checklist="docs/GOVERNANCE_ROLLOUT_RUNBOOK.md#go-live-mode-parameters"

  log "Checking go-live mode parameters (governance enforce, role gate, live membership, release gate)..."

  # name|label
  local specs=(
    "/citadel/governance/enforce/${ENVIRONMENT}|governance enforce"
    "/citadel/authz/role-gate/${ENVIRONMENT}|role gate"
    "/citadel/authz/live-membership/${ENVIRONMENT}|live membership"
    "/citadel/governance/release-gate/${ENVIRONMENT}|release gate"
  )
  local spec param_name label value stderr_file stderr_output rc
  for spec in ${specs[@]+"${specs[@]}"}; do
    IFS='|' read -r param_name label <<<"$spec"
    stderr_file=$(mktemp)
    rc=0
    value=$(aws ssm get-parameter \
      --name "$param_name" \
      --region "$CDK_DEFAULT_REGION" \
      $profile_flag \
      --query Parameter.Value --output text \
      2>"$stderr_file") || rc=$?
    stderr_output=$(cat "$stderr_file" 2>/dev/null || true)
    rm -f "$stderr_file"

    if [ $rc -ne 0 ]; then
      warn "Go-live check: could not verify the $label mode at $param_name: ${stderr_output:-aws exited $rc}"
      continue
    fi

    value=$(printf '%s' "$value" | tr '[:upper:]' '[:lower:]' | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//')
    case "$value" in
      strict)
        ok "Go-live: $label is strict ($param_name)"
        ;;
      shadow|permissive)
        warn "Go-live: $label mode at $param_name is still '$value' in production-like environment '$ENVIRONMENT'. Flip it to strict after its soak, or record the decision to stay. See $checklist."
        ;;
      *)
        warn "Go-live check: the $label mode at $param_name holds an unexpected value '$value'. See $checklist."
        ;;
    esac
  done
  return 0
}

# --- CDK bootstrap preflight (CIT-616) ---
# `cdk deploy` of an asset-bearing stack needs the bootstrap stack in the
# stack's own region. The edge stack always lives in us-east-1, so a fresh
# account (or a home region other than us-east-1) used to fail only after the
# backend stacks had spent 15 minutes deploying. This probes the same SSM
# parameter the CDK CLI reads, /cdk-bootstrap/<qualifier>/version, in seconds
# and before any build. Read-only; it never bootstraps (cdk bootstrap creates
# IAM roles, a bucket and a repository, which is the operator's call).
cdk_bootstrap_qualifier() {
  local cdk_json="${CDK_JSON_PATH:-${SCRIPT_DIR}/backend/cdk.json}" qualifier=""
  if [ -f "$cdk_json" ]; then
    qualifier=$(python3 - "$cdk_json" <<'PY' 2>/dev/null || true
import json, sys
with open(sys.argv[1]) as f:
    print(json.load(f).get("context", {}).get("@aws-cdk/core:bootstrapQualifier", "") or "")
PY
)
  fi
  [ -n "$qualifier" ] || qualifier="hnb659fds"
  printf '%s' "$qualifier"
}

# Args: <region>. Returns 0 when the bootstrap stack is present, exits 1 with
# the exact `cdk bootstrap` command when it is not or when that cannot be told.
check_cdk_bootstrap() {
  local region="$1"
  local qualifier param_name profile_flag="" version stderr_output rc=0
  [ -n "${AWS_PROFILE:-}" ] && profile_flag="--profile $AWS_PROFILE"

  qualifier=$(cdk_bootstrap_qualifier)
  if ! [[ "$qualifier" =~ ^[A-Za-z0-9]+$ ]]; then
    err "backend/cdk.json sets an invalid @aws-cdk/core:bootstrapQualifier ('$qualifier'): expected letters and digits only."
    exit 1
  fi
  param_name="/cdk-bootstrap/${qualifier}/version"

  log "Checking CDK bootstrap in $region ($param_name)..."
  local errfile
  errfile=$(mktemp "${TMPDIR:-/tmp}/deploy-bootstrap-stderr.XXXXXX")
  version=$(aws ssm get-parameter \
    --name "$param_name" \
    --region "$region" \
    $profile_flag \
    --query Parameter.Value --output text 2>"$errfile") || rc=$?
  stderr_output=$(tr '\n' ' ' < "$errfile")
  rm -f "$errfile"

  if [ $rc -eq 0 ]; then
    ok "CDK bootstrap present in $region (qualifier $qualifier, version $version)"
    return 0
  fi

  if echo "$stderr_output" | grep -q "ParameterNotFound"; then
    err "CDK is not bootstrapped in $region: $param_name does not exist."
    err "Bootstrap it once, then re-run (the edge stack and the cross-region export both use CDK assets):"
    err "  npx cdk bootstrap aws://${CDK_DEFAULT_ACCOUNT}/${region}${profile_flag:+ $profile_flag}"
    exit 1
  fi

  # Anything else is NOT evidence of absence. Fail closed and name the cause,
  # with the same classification ensure_api_key_pepper uses.
  err "Could not verify the CDK bootstrap in $region ($param_name) — aborting deploy."
  if echo "$stderr_output" | grep -qiE "ExpiredToken|InvalidClientTokenId|UnrecognizedClientException|could not be found|Unable to locate credentials|You need to authenticate|Midway"; then
    err "Cause: AWS credentials appear to be missing or expired. Re-authenticate and retry."
  elif echo "$stderr_output" | grep -qiE "AccessDenied|not authorized|UnauthorizedOperation"; then
    err "Cause: AccessDenied — the current identity lacks ssm:GetParameter on $param_name in $region."
  elif echo "$stderr_output" | grep -qiE "could not connect to the endpoint|InvalidRegion|is not a valid region"; then
    err "Cause: region error — check the region ($region)."
  else
    err "Cause: unrecognized error from aws ssm get-parameter (see below)."
  fi
  err "aws ssm get-parameter said: $stderr_output"
  exit 1
}

# The edge stack (us-east-1) is in scope for all and frontend deploys and for a
# single-stack deploy of the edge or frontend stack.
edge_stack_in_scope() {
  case "${DEPLOY_MODE:-all}" in
    all|frontend) return 0 ;;
    single)
      case "${STACK_NAME:-}" in
        citadel-edge-*|citadel-frontend-*) return 0 ;;
      esac
      ;;
  esac
  return 1
}

# Main-flow entry: the home region always, the edge region when the edge stack
# is in scope and differs from it. Runs under --dry-run too (read-only).
check_cdk_bootstrap_regions() {
  check_cdk_bootstrap "$CDK_DEFAULT_REGION"
  if edge_stack_in_scope; then
    local edge_region
    edge_region=$(stack_region "citadel-edge-${ENVIRONMENT}")
    if [ "$edge_region" != "$CDK_DEFAULT_REGION" ]; then
      check_cdk_bootstrap "$edge_region"
    fi
  fi
}

# --- Permissions boundary preflight (CIT-612) ---
# The grant-bearing stacks (gateway: publish handler; arbiter: credential
# vender and worker wrapper) hold iam:CreateRole / iam:PutRolePolicy conditioned
# on the family permissions boundary. A minted role without its boundary cannot
# have its policy rewritten, so the rollout order in docs/POLICY_MANAGER.md
# ("Rolling out the boundaries") is: deploy the backend stack, attach the
# boundaries, deploy the rest. This enforces it by running the read-only
# `boundaries:check` script after the backend stack and before those two.
# Exit 0 = every minted role carries its boundary. Exit 1 = a role lacks it (or
# an error or conflict). Exit 3 = the boundary policies do not exist yet. Any
# other outcome (npm missing, the script crashing) fails closed.
# --allow-unbounded-roles turns the refusal into a warning.
preflight_minted_role_boundaries() {
  local env="$ENVIRONMENT" region="$CDK_DEFAULT_REGION"
  local out="" rc=0 reason=""
  local npm_env=()
  [ -n "${AWS_PROFILE:-}" ] && npm_env=(env "AWS_PROFILE=$AWS_PROFILE")

  log "Checking permissions boundaries on minted roles (before gateway and arbiter)..."
  if ! command -v npm >/dev/null 2>&1; then
    rc=127
    reason="npm is not available, so the boundaries could not be checked"
  else
    out=$(${npm_env[@]+"${npm_env[@]}"} npm run --silent boundaries:check --prefix backend -- \
      --environment "$env" --region "$region" 2>&1) || rc=$?
    [ -n "$out" ] && printf '%s\n' "$out" | tee -a "$DEPLOY_LOG"
  fi

  if [ $rc -eq 0 ]; then
    ok "Every minted role carries its permissions boundary"
    return 0
  fi

  local profile_prefix="${AWS_PROFILE:+AWS_PROFILE=$AWS_PROFILE }"
  local attach="${profile_prefix}npx ts-node --project tsconfig.scripts.json scripts/attach-permissions-boundaries.ts --environment $env --region $region"
  if [ $rc -eq 3 ]; then
    reason="the boundary policies do not exist yet (first rollout)"
  elif [ $rc -eq 1 ]; then
    reason="a minted role lacks its permissions boundary (see the report above)"
  elif [ -z "$reason" ]; then
    reason="boundaries:check failed with exit $rc (see above), so the boundaries could not be verified"
  fi

  if [ "${ALLOW_UNBOUNDED_ROLES:-false}" = "true" ]; then
    warn "Permissions boundary preflight: $reason."
    warn "--allow-unbounded-roles supplied: deploying the grant-bearing stacks anyway. Roles without a boundary cannot have their policy rewritten until it is attached."
    return 0
  fi

  err "Permissions boundary preflight: $reason."
  err "Refusing to deploy citadel-gateway-$env and citadel-arbiter-$env (they hold the role-minting grants)."
  if [ $rc -eq 3 ]; then
    err "Deploy citadel-backend-$env first (./deploy.sh citadel-backend-$env), which creates the boundary policies, then attach and re-run."
  fi
  err "Attach the boundaries (dry run first, then apply), then re-run:"
  err "  (cd backend && $attach --dry-run)"
  err "  (cd backend && $attach --apply)"
  err "To deploy anyway, pass --allow-unbounded-roles (docs/POLICY_MANAGER.md, \"Rolling out the boundaries\")."
  return 1
}

# Single-stack deploys: only the arbiter and gateway stacks carry the grants.
gate_single_stack_boundaries() {
  case "$1" in
    citadel-arbiter-*|citadel-gateway-*) preflight_minted_role_boundaries ;;
    *) return 0 ;;
  esac
}

# --- Classify a failed deploy attempt's captured output ---
# Echoes "retry" if the failure looks like a CloudFormation-side transient
# (worth a retry), or "fail-fast:<root-cause-line>" if the failure is a
# deterministic client-side problem (missing binary, subprocess crash, CDK
# synth/type error) that a bare retry cannot fix — retrying just wastes
# 10s+ and reproduces the identical error.
classify_deploy_failure() {
  local output="$1"

  # Deterministic client-side signatures: retrying will reproduce them exactly.
  local root_cause
  root_cause=$(echo "$output" | grep -E "spawnSync .* ENOENT|Subprocess exited with error|error TS[0-9]+:|SyntaxError:|Cannot find module|is not a function|Error: Cannot find" | tail -1)
  if [ -n "$root_cause" ]; then
    echo "fail-fast:$root_cause"
    return 0
  fi

  echo "retry"
}

# --- Region a stack deploys to ---
# The edge stack holds the CLOUDFRONT-scoped WAFv2 web ACL, which AWS only
# allows in us-east-1 (backend/lib/edge-stack.ts pins it there). Every other
# stack deploys to CDK_DEFAULT_REGION. Status checks and cleanup in
# deploy_stack must address the region the stack actually lives in.
stack_region() {
  case "$1" in
    citadel-edge-*) echo "us-east-1" ;;
    *)              echo "$CDK_DEFAULT_REGION" ;;
  esac
}

# --- Delete a stack that failed to create or delete (CIT-707) ---
# A stack in ROLLBACK_COMPLETE or DELETE_FAILED cannot be updated, so a retry
# needs it deleted first. Deleting a stack is destructive and sits outside
# deletion_gate (which reads cdk diff), so it needs its own explicit flag:
# --allow-failed-stack-delete. Resources the failed create left behind (fixed
# names, retained resources) are printed first, so the operator sees what the
# next create will collide with. A failed delete-stack call or a failed
# stack-delete-complete wait is an error, not something to carry on past.
# Args: stack name, region, profile flag ("" or "--profile <name>"), status.
# Returns 0 when the stack is gone; 1 when refused or the delete failed.
delete_failed_stack() {
  local stack_name="$1"
  local stack_region_arg="$2"
  local profile_arg="$3"
  local stack_state="$4"

  local remaining
  remaining=$(aws cloudformation list-stack-resources \
    --stack-name "$stack_name" \
    --region "$stack_region_arg" \
    $profile_arg \
    --query "StackResourceSummaries[?ResourceStatus!='DELETE_COMPLETE'].[LogicalResourceId,ResourceType,ResourceStatus,PhysicalResourceId]" \
    --output text 2>/dev/null || echo "")
  if [ -n "$remaining" ]; then
    warn "$stack_name still holds these resources (logical id, type, status, physical id):"
    echo "$remaining" | sed 's/^/    /' | tee -a "$DEPLOY_LOG"
  fi

  if [ "${ALLOW_FAILED_STACK_DELETE:-false}" != "true" ]; then
    err "$stack_name is in $stack_state and must be deleted before it can be deployed again. Refusing to delete it without --allow-failed-stack-delete."
    err "Check the resources above, then re-run with --allow-failed-stack-delete to delete the stack and deploy it fresh (docs/DEPLOYMENT.md, \"Failed stacks\")."
    return 1
  fi

  warn "$stack_name is in $stack_state — deleting it (--allow-failed-stack-delete)..."
  if ! aws cloudformation delete-stack \
      --stack-name "$stack_name" \
      --region "$stack_region_arg" \
      $profile_arg; then
    err "delete-stack failed for $stack_name — not deploying."
    return 1
  fi
  if ! aws cloudformation wait stack-delete-complete \
      --stack-name "$stack_name" \
      --region "$stack_region_arg" \
      $profile_arg; then
    err "$stack_name did not finish deleting (stack-delete-complete failed); it may be in DELETE_FAILED. Fix the blocking resource and re-run."
    return 1
  fi
  ok "$stack_name deleted"
  return 0
}

# --- Deploy a single stack with retry ---
deploy_stack() {
  local stack_name="$1"
  # Optional 2nd arg: "true" adds `cdk deploy --exclusively`, so this single
  # invocation does not pull in the stack's dependencies. Used ONLY for
  # single-stack mode (DEPLOY_MODE=single) — deploy_all_stacks/--backend-only/
  # --frontend-only intentionally deploy dependency chains together and must
  # keep calling this with the arg omitted (defaults to "false").
  local exclusively="${2:-false}"
  local stack_deploy_region
  stack_deploy_region=$(stack_region "$stack_name")
  local attempt=1
  local max_attempts=2
  local profile_flag=""
  [ -n "${AWS_PROFILE:-}" ] && profile_flag="--profile $AWS_PROFILE"

  # Pre-check: a stack in ROLLBACK_COMPLETE or DELETE_FAILED cannot be updated.
  # Delete it first, but only with --allow-failed-stack-delete (CIT-707).
  local stack_status
  stack_status=$(aws cloudformation describe-stacks \
    --stack-name "$stack_name" \
    --region "$stack_deploy_region" \
    $profile_flag \
    --query 'Stacks[0].StackStatus' \
    --output text 2>/dev/null || echo "NOT_FOUND")

  if [ "$stack_status" = "ROLLBACK_COMPLETE" ] || [ "$stack_status" = "DELETE_FAILED" ]; then
      delete_failed_stack "$stack_name" "$stack_deploy_region" "$profile_flag" "$stack_status" || return 1
      ok "$stack_name deleted, proceeding with fresh deploy"
    elif [ "$stack_status" = "REVIEW_IN_PROGRESS" ]; then
      # REVIEW_IN_PROGRESS means a first change set was created but never
      # executed — typically a side-effect of a prior `cdk diff` or a
      # changeset preview that was never applied. CloudFormation will NOT
      # let us create a new changeset here until the orphaned one is
      # deleted. Drop the changeset(s), then delete the empty stack object
      # so the next deploy is a clean greenfield create.
      warn "$stack_name is in REVIEW_IN_PROGRESS — clearing orphaned change sets..."
      local cs_names
      cs_names=$(aws cloudformation list-change-sets \
        --stack-name "$stack_name" \
        --region "$stack_deploy_region" \
        $profile_flag \
        --query 'Summaries[].ChangeSetName' \
        --output text 2>/dev/null || echo "")
      for cs in $cs_names; do
        aws cloudformation delete-change-set \
          --stack-name "$stack_name" \
          --change-set-name "$cs" \
          --region "$stack_deploy_region" \
          $profile_flag 2>/dev/null || true
      done
      aws cloudformation delete-stack \
        --stack-name "$stack_name" \
        --region "$stack_deploy_region" \
        $profile_flag 2>/dev/null || true
      aws cloudformation wait stack-delete-complete \
        --stack-name "$stack_name" \
        --region "$stack_deploy_region" \
        $profile_flag 2>/dev/null || true
      ok "$stack_name reset, proceeding with fresh deploy"
    fi

  while [ $attempt -le $max_attempts ]; do
    # Re-check the container runtime immediately before EACH attempt — it
    # can disappear mid-run (e.g. Docker Desktop auto-updating), and a stale
    # "it was there at script start" assumption would otherwise burn a full
    # retry cycle on a doomed attempt before failing.
    local docker_cmd="${CDK_DOCKER:-docker}"
    if ! command -v "$docker_cmd" &>/dev/null; then
      popd > /dev/null 2>&1 || true
      err "Container runtime '$docker_cmd' is no longer available (attempt $attempt/$max_attempts) — aborting $stack_name deploy."
      return 1
    fi

    log "Deploying $stack_name (attempt $attempt/$max_attempts)..."
    pushd backend > /dev/null
    # --require-approval never: cdk's own approval prompt (IAM and security
    # group broadening) cannot be answered by a pipeline and would hang it.
    # The review it stands in for happens before this line: the expected-ref,
    # tree-state and stack-coverage checks, the printed cdk diff, the deletion
    # and replacement gates, and the GitHub environment approval or the
    # operator's own run. Pipelines must call this script rather than run
    # `cdk deploy` themselves (scripts/__tests__/no-cdk-deploy-outside-deploy-sh.test.js).
    local cmd="npx cdk deploy $stack_name --app cdk.out --require-approval never --outputs-file ../cdk-outputs.json"
    [ "$exclusively" = "true" ] && cmd="$cmd --exclusively"
    [ -n "${AWS_PROFILE:-}" ] && cmd="$cmd --profile $AWS_PROFILE"
    # Context flags (provenance, adminEmail) are baked into the cloud assembly
    # at synth time — do NOT repeat them here.

    local attempt_output
    local attempt_rc=0
    attempt_output=$($cmd 2>&1) || attempt_rc=$?
    echo "$attempt_output" | tee -a "$DEPLOY_LOG"
    popd > /dev/null

    if [ $attempt_rc -eq 0 ]; then
      ok "$stack_name deployed successfully"
      return 0
    fi

    # Classify before deciding whether a retry is worthwhile. Deterministic
    # client-side failures (missing binary, crashed subprocess, synth/type
    # errors) will fail identically on a second attempt — fail fast instead.
    local classification
    classification=$(classify_deploy_failure "$attempt_output")
    if [[ "$classification" == fail-fast:* ]]; then
      err "$stack_name failed with a deterministic error — not retrying."
      err "Root cause: ${classification#fail-fast:}"
      return 1
    fi

    # Check if stack ended up in ROLLBACK_COMPLETE — delete before retry
    stack_status=$(aws cloudformation describe-stacks \
      --stack-name "$stack_name" \
      --region "$stack_deploy_region" \
      $profile_flag \
      --query 'Stacks[0].StackStatus' \
      --output text 2>/dev/null || echo "NOT_FOUND")

    if [ "$stack_status" = "ROLLBACK_COMPLETE" ]; then
      warn "$stack_name rolled back to ROLLBACK_COMPLETE."
      delete_failed_stack "$stack_name" "$stack_deploy_region" "$profile_flag" "$stack_status" || return 1
    fi

    if [ $attempt -lt $max_attempts ]; then
      warn "$stack_name failed, retrying in ${CDK_DEPLOY_RETRY_SLEEP:-10}s..."
      sleep "${CDK_DEPLOY_RETRY_SLEEP:-10}"
    fi
    attempt=$((attempt + 1))
  done

  err "$stack_name failed after $max_attempts attempts"
  return 1
}

# --- Deploy all stacks in dependency order ---
deploy_all_stacks() {
  local env="$ENVIRONMENT"
  local failed=()

  # Dependency graph (from backend/bin/app.ts):
  #   backend       ← root
  #   projects      ← backend      (projects/conversations domain split from backend)
  #   registry      ← backend      (registry/agent-import domain split from backend)
  #   services      ← backend
  #   gateway       ← backend
  #   governance    ← backend      (governance tables + resolvers split from backend)
  #   arbiter       ← services
  #   telemetry     ← backend, arbiter
  #   edge          ← root         (us-east-1: CloudFront WAF web ACL)
  #   frontend      ← arbiter, telemetry, edge
  #
  # Stacks sharing a parent deploy sequentially here (rather than in parallel)
  # so a rollback in one doesn't disturb a sibling mid-deploy. The CDK tooling
  # handles the topological ordering internally; this list only enforces
  # which stacks deploy.sh attempts and in what order.
  deploy_stack "citadel-backend-$env" || failed+=("backend")

  # CIT-612: the gateway and arbiter stacks hold the role-minting grants, which
  # only work on roles that carry their permissions boundary. Check right after
  # the backend stack (it creates the boundary policies). On a refusal the two
  # stacks are skipped and the run fails; the stacks that mint no roles still
  # deploy. A skipped arbiter also skips telemetry, edge and frontend.
  local boundaries_ok=true
  if [ ${#failed[@]} -eq 0 ]; then
    preflight_minted_role_boundaries || boundaries_ok=false
  fi

  if [ ${#failed[@]} -eq 0 ]; then
    # ProjectsStack, RegistryStack, ServicesStack, GatewayStack, and
    # GovernanceStack all depend on BackendStack only (no interdependency
    # among the five). Projects/registry are LEAF stacks — nothing else
    # depends on them, so no other named deploy pulls them in transitively;
    # they MUST be deployed explicitly here.
    deploy_stack "citadel-projects-$env"   || failed+=("projects")
    deploy_stack "citadel-registry-$env"   || failed+=("registry")
    deploy_stack "citadel-services-$env"   || failed+=("services")
    if [ "$boundaries_ok" = true ]; then
      deploy_stack "citadel-gateway-$env"  || failed+=("gateway")
    else
      warn "Skipping gateway — minted roles lack their permissions boundary"
      failed+=("gateway")
    fi
    deploy_stack "citadel-governance-$env" || failed+=("governance")
  else
    warn "Skipping projects/registry/services/gateway/governance — backend failed"
  fi

  if [ "$boundaries_ok" != true ]; then
    warn "Skipping arbiter — minted roles lack their permissions boundary"
    failed+=("arbiter")
  elif [ ${#failed[@]} -eq 0 ] || [[ ! " ${failed[*]-} " =~ " backend " && ! " ${failed[*]-} " =~ " services " ]]; then
    deploy_stack "citadel-arbiter-$env" || failed+=("arbiter")
  else
    warn "Skipping arbiter — dependency failed (${failed[*]-})"
  fi

  if [ ${#failed[@]} -eq 0 ] || [[ ! " ${failed[*]-} " =~ " backend " && ! " ${failed[*]-} " =~ " arbiter " ]]; then
    deploy_stack "citadel-telemetry-$env" || failed+=("telemetry")
  else
    warn "Skipping telemetry — dependency failed (${failed[*]-})"
  fi

  if [ ${#failed[@]} -eq 0 ] || [[ ! " ${failed[*]-} " =~ " backend " && ! " ${failed[*]-} " =~ " arbiter " && ! " ${failed[*]-} " =~ " telemetry " ]]; then
    # EdgeStack (us-east-1, CloudFront WAF) deploys BEFORE the frontend: the
    # frontend reads its web ACL ARN through a cross-region export, so the
    # export must exist first. The edge stack depends on nothing itself.
    deploy_stack "citadel-edge-$env" || failed+=("edge")
    if [[ " ${failed[*]-} " =~ " edge " ]]; then
      warn "Skipping frontend — the edge stack failed. A fresh account needs us-east-1 bootstrapped first (see docs/DEPLOYMENT.md, 'Edge stack')."
    else
      deploy_stack "citadel-frontend-$env" || failed+=("frontend")
    fi
  else
    warn "Skipping edge and frontend — dependency failed (${failed[*]-})"
  fi

  if [ ${#failed[@]} -ne 0 ]; then
    err "Failed stacks: ${failed[*]-}"
    return 1
  fi
  ok "All stacks deployed"
}

# --- CloudFront invalidation with polling ---
invalidate_cloudfront() {
  local dist_id="$1"

  log "Creating CloudFront invalidation for $dist_id..."
  local inv_id
  # CloudFront API lives in us-east-1 — override AWS_DEFAULT_REGION for these calls
  inv_id=$(AWS_DEFAULT_REGION=us-east-1 aws cloudfront create-invalidation \
    --distribution-id "$dist_id" \
    --paths "/*" \
    --query 'Invalidation.Id' --output text)

  log "Invalidation $inv_id created, waiting for completion..."
  local status="InProgress"
  local wait_count=0
  while [ "$status" = "InProgress" ] && [ $wait_count -lt 60 ]; do
    sleep 5
    status=$(AWS_DEFAULT_REGION=us-east-1 aws cloudfront get-invalidation \
      --distribution-id "$dist_id" \
      --id "$inv_id" \
      --query 'Invalidation.Status' --output text)
    wait_count=$((wait_count + 1))
  done

  if [ "$status" = "Completed" ]; then
    ok "CloudFront invalidation completed"
  else
    warn "CloudFront invalidation status: $status (may still be in progress)"
  fi
}

# --- Verify frontend bundle in S3 ---
verify_frontend_bundle() {
  local bucket="citadel-frontend-${ENVIRONMENT}-${CDK_DEFAULT_ACCOUNT}-${CDK_DEFAULT_REGION}"
  local profile_flag=""
  [ -n "${AWS_PROFILE:-}" ] && profile_flag="--profile $AWS_PROFILE"

  log "Verifying frontend bundle in s3://$bucket..."

  # Check that index.html exists and is recent
  local last_modified
  last_modified=$(aws s3api head-object \
    --bucket "$bucket" \
    --key "index.html" \
    --region "$CDK_DEFAULT_REGION" \
    $profile_flag \
    --query 'LastModified' --output text 2>/dev/null || echo "NOT_FOUND")

  if [ "$last_modified" = "NOT_FOUND" ]; then
    err "index.html not found in S3 bucket"
    return 1
  fi

  # Count JS/CSS assets in S3
  local s3_asset_count
  s3_asset_count=$(aws s3 ls "s3://$bucket/assets/" \
    --region "$CDK_DEFAULT_REGION" \
    $profile_flag \
    --recursive 2>/dev/null | wc -l | tr -d ' ')

  # Count local assets
  local local_asset_count=0
  if [ -d "frontend/build/assets" ]; then
    local_asset_count=$(find frontend/build/assets -type f | wc -l | tr -d ' ')
  fi

  if [ "$s3_asset_count" -ge "$local_asset_count" ] && [ "$local_asset_count" -gt 0 ]; then
    ok "S3 bundle verified ($s3_asset_count assets, index.html updated: $last_modified)"
  else
    warn "Asset count mismatch — S3: $s3_asset_count, local: $local_asset_count"
  fi
}

# --- Post-deploy health check ---
health_check() {
  local frontend_url="$1"
  log "Running health check on $frontend_url..."

  local http_code
  http_code=$(curl -s -o /dev/null -w "%{http_code}" --max-time 10 "$frontend_url" 2>/dev/null || echo "000")

  if [ "$http_code" = "200" ]; then
    ok "Health check passed (HTTP $http_code)"
  else
    warn "Health check returned HTTP $http_code (CloudFront may still be propagating)"
  fi
}

# --- Post-deploy smoke (CIT-561) ---
# Runs backend/scripts/smoke/deployed-smoke.mjs (`npm run smoke --prefix
# backend`) against the environment that was just deployed: Cognito auth, the
# project subscription authorizer (negative probe), a chat round-trip, a tool
# run, the Echo Demo workflow and the blueprint catalog. Without it a broken
# connect-time authorizer or chat path is found by a person.
#
# Inputs:
#   - from the backend stack outputs (CloudFormation, not cdk-outputs.json,
#     which only holds the stacks of the LAST `cdk deploy` call):
#     UserPoolId, UserPoolClientId, GraphQLApiUrl
#   - from the environment (a dedicated smoke user and fixtures; see
#     backend/scripts/smoke/README.md):
#       SMOKE_USERNAME, SMOKE_PASSWORD, SMOKE_PROJECT_ID,
#       SMOKE_ECHO_WORKFLOW_ID, SMOKE_TOOL_ID
#     SMOKE_TOOL_ID names the smoke echo tool, which backend/lib seeds in
#     every environment as `smoke-echo-tool` (optional, defaulted below).
#   - SMOKE_TIMEOUT_SECONDS (default 600) caps the whole run.
#
# Sets SMOKE_STATUS (recorded in deployment-manifest.json):
#   passed          the smoke ran and every check passed (return 0)
#   failed          a check failed, the run timed out, or a stack output was
#                   missing (return 1)
#   skipped         fixtures not configured in dev/test: warn and continue
#                   (return 0)
#   not_configured  fixtures not configured in any other environment: refuse
#                   (return 1). `--no-verify` is the explicit opt-out.
# The JSON report is kept in deployment-smoke-report.json (gitignored via the
# `deployment-*.json` rule) so a pipeline can upload it as an artifact.
SMOKE_STATUS="not_run"
SMOKE_REPORT_FILE="deployment-smoke-report.json"

# Prints one output value of a deployed stack; empty when absent. `aws --output
# text` prints "None" for a missing JMESPath match.
stack_output() {
  local stack="$1" key="$2" value
  value=$(aws cloudformation describe-stacks \
    --stack-name "$stack" \
    --region "$CDK_DEFAULT_REGION" \
    ${AWS_PROFILE:+--profile "$AWS_PROFILE"} \
    --query "Stacks[0].Outputs[?OutputKey=='${key}'].OutputValue | [0]" \
    --output text 2>/dev/null || true)
  [ "$value" = "None" ] && value=""
  printf '%s' "$value"
}

execute_deployed_smoke() {
  header "Post-deploy smoke"
  SMOKE_STATUS="failed"

  # CIT-611: the seeder (backend/src/lambda/seed-smoke-echo-tool) registers the
  # tool under a constant id, so SMOKE_TOOL_ID is optional. Only the user and
  # project fixtures are operator-supplied.
  [ -n "${SMOKE_TOOL_ID:-}" ] || SMOKE_TOOL_ID="smoke-echo-tool"

  local missing=() var
  for var in SMOKE_USERNAME SMOKE_PASSWORD SMOKE_PROJECT_ID SMOKE_ECHO_WORKFLOW_ID; do
    [ -n "${!var:-}" ] || missing+=("$var")
  done
  if [ ${#missing[@]} -gt 0 ]; then
    case "$ENVIRONMENT" in
      dev|test)
        warn "Post-deploy smoke skipped: ${missing[*]-} not set (see backend/scripts/smoke/README.md)"
        SMOKE_STATUS="skipped"
        return 0
        ;;
      *)
        SMOKE_STATUS="not_configured"
        err "Post-deploy smoke cannot run in '$ENVIRONMENT': ${missing[*]-} not set."
        err "Provide the smoke user and fixtures (backend/scripts/smoke/README.md), or pass --no-verify to skip the smoke on purpose."
        return 1
        ;;
    esac
  fi

  local backend_stack="citadel-backend-$ENVIRONMENT"
  local user_pool_id client_id appsync_url
  user_pool_id=$(stack_output "$backend_stack" "UserPoolId")
  client_id=$(stack_output "$backend_stack" "UserPoolClientId")
  appsync_url=$(stack_output "$backend_stack" "GraphQLApiUrl")
  local out_missing=()
  [ -n "$user_pool_id" ] || out_missing+=("UserPoolId")
  [ -n "$client_id" ]    || out_missing+=("UserPoolClientId")
  [ -n "$appsync_url" ]  || out_missing+=("GraphQLApiUrl")
  if [ ${#out_missing[@]} -gt 0 ]; then
    err "Post-deploy smoke cannot run: $backend_stack has no output ${out_missing[*]-}."
    return 1
  fi

  log "Running smoke against $backend_stack (timeout ${SMOKE_TIMEOUT_SECONDS:-600}s)..."
  rm -f "$SMOKE_REPORT_FILE"
  local smoke_rc=0 smoke_stderr
  smoke_stderr=$(mktemp "${TMPDIR:-/tmp}/deploy-smoke-stderr.XXXXXX")
  # A subshell keeps the smoke credentials out of this script's environment
  # and off any command line. The smoke script prints its JSON report on
  # stdout and its diagnostics on stderr.
  (
    export USER_POOL_ID="$user_pool_id" CLIENT_ID="$client_id" APPSYNC_URL="$appsync_url" REGION="$CDK_DEFAULT_REGION"
    export SMOKE_USERNAME SMOKE_PASSWORD
    export PROJECT_ID="$SMOKE_PROJECT_ID" ECHO_WORKFLOW_ID="$SMOKE_ECHO_WORKFLOW_ID"
    export SMOKE_TOOL_ID
    perl -e 'alarm shift; exec @ARGV' "${SMOKE_TIMEOUT_SECONDS:-600}" \
      npm run --silent smoke --prefix backend
  ) > "$SMOKE_REPORT_FILE" 2> "$smoke_stderr" || smoke_rc=$?
  if [ -s "$smoke_stderr" ]; then
    tee -a "$DEPLOY_LOG" < "$smoke_stderr" >&2
  fi
  rm -f "$smoke_stderr"

  if [ $smoke_rc -eq 0 ]; then
    SMOKE_STATUS="passed"
    ok "Post-deploy smoke passed (report: $SMOKE_REPORT_FILE)"
    return 0
  fi

  err "Post-deploy smoke FAILED (exit $smoke_rc). Report: $SMOKE_REPORT_FILE"
  # Name each failing check; best effort, the raw report is the source of truth.
  python3 - "$SMOKE_REPORT_FILE" <<'PY' 2>/dev/null | tee -a "$DEPLOY_LOG" || true
import json, sys
with open(sys.argv[1]) as f:
    report = json.load(f)
for check in report.get("checks", []):
    if not check.get("pass"):
        print("  failed check: %s: %s" % (check.get("name"), check.get("error", "no detail")))
PY
  return 1
}

# --- Smoke result metrics (CIT-647, CIT-729) ---
# Publishes one datapoint of Citadel/Deploy SmokeFailed (Count, dimension
# Environment): 1 for a failed smoke, 0 for a passed one. The telemetry
# stack's citadel-deploy-smoke-failed-<env> alarm reads it, so a failed probe
# reaches the alarm topic and not only the person running this script. The
# namespace and metric name are pinned against backend/src/utils/
# metrics-constants.ts by backend/test/telemetry-stack-deploy-smoke-alarm.test.ts.
# Needs cloudwatch:PutMetricData for the Citadel/Deploy namespace (see
# docs/DEPLOYMENT.md). Best effort: a failed publish prints a warning and
# always returns 0, so it never changes the smoke result or the exit code. No
# publish in dry-run mode.
publish_smoke_result() {
  local value="$1" put_err first_line
  if [ "${DRY_RUN:-false}" = true ]; then
    return 0
  fi
  put_err=$(mktemp "${TMPDIR:-/tmp}/deploy-smoke-metric.XXXXXX" 2>/dev/null) || put_err=""
  if [ -z "$put_err" ]; then
    warn "Could not publish the smoke result metric (no temp file); the deploy-smoke-failed alarm will not see this run"
    return 0
  fi
  if aws cloudwatch put-metric-data \
      --namespace Citadel/Deploy \
      --metric-name SmokeFailed \
      --dimensions "Environment=$ENVIRONMENT" \
      --value "$value" \
      --unit Count \
      --region "$CDK_DEFAULT_REGION" \
      --cli-connect-timeout 10 --cli-read-timeout 20 \
      ${AWS_PROFILE:+--profile "$AWS_PROFILE"} \
      >/dev/null 2> "$put_err"; then
    log "Published smoke result metric (Citadel/Deploy SmokeFailed=$value, Environment=$ENVIRONMENT)"
  else
    first_line=$(head -n 1 "$put_err" 2>/dev/null || true)
    warn "Could not publish the smoke result metric (needs cloudwatch:PutMetricData on namespace Citadel/Deploy): ${first_line:-no error output}. The smoke result and exit code are unchanged."
  fi
  rm -f "$put_err"
  return 0
}

# CIT-729: one datapoint of Citadel/Deploy SmokeSkipped (Count, dimension
# Environment): 1 when the smoke was skipped for missing configuration (dev and
# test), 0 when the smoke ran. No alarm reads it; it lets an operator tell "no
# failure" from "no smoke", because a skipped smoke publishes no SmokeFailed.
# Same rules as publish_smoke_result: best effort (a failed publish warns and
# returns 0, so the smoke result and the exit code never change) and no publish
# in dry-run mode. It is kept as its own function, not a shared helper, because
# backend/test/telemetry-stack-deploy-smoke-alarm.test.ts pins the literal
# `--metric-name SmokeFailed` in publish_smoke_result.
publish_smoke_skipped() {
  local value="$1" put_err first_line
  if [ "${DRY_RUN:-false}" = true ]; then
    return 0
  fi
  put_err=$(mktemp "${TMPDIR:-/tmp}/deploy-smoke-metric.XXXXXX" 2>/dev/null) || put_err=""
  if [ -z "$put_err" ]; then
    warn "Could not publish the SmokeSkipped metric (no temp file); Citadel/Deploy will not show whether this run skipped the smoke"
    return 0
  fi
  if aws cloudwatch put-metric-data \
      --namespace Citadel/Deploy \
      --metric-name SmokeSkipped \
      --dimensions "Environment=$ENVIRONMENT" \
      --value "$value" \
      --unit Count \
      --region "$CDK_DEFAULT_REGION" \
      --cli-connect-timeout 10 --cli-read-timeout 20 \
      ${AWS_PROFILE:+--profile "$AWS_PROFILE"} \
      >/dev/null 2> "$put_err"; then
    log "Published smoke skipped metric (Citadel/Deploy SmokeSkipped=$value, Environment=$ENVIRONMENT)"
  else
    first_line=$(head -n 1 "$put_err" 2>/dev/null || true)
    warn "Could not publish the SmokeSkipped metric (needs cloudwatch:PutMetricData on namespace Citadel/Deploy): ${first_line:-no error output}. The smoke result and exit code are unchanged."
  fi
  rm -f "$put_err"
  return 0
}

# Runs the post-deploy smoke (execute_deployed_smoke) and publishes its
# result. SmokeFailed: 0 when it passed, 1 when it returned non-zero (a failed
# check, a timeout, missing stack outputs, or fixtures not configured outside
# dev/test: in each the stacks are deployed but not verified); a smoke skipped
# in dev/test publishes no SmokeFailed. SmokeSkipped (CIT-729): 1 when the
# smoke was skipped, 0 when it passed or failed; fixtures not configured
# outside dev/test publish none (the run is refused, not skipped). Returns the
# smoke's own status.
run_post_deploy_smoke() {
  local smoke_rc=0
  execute_deployed_smoke || smoke_rc=$?
  if [ $smoke_rc -ne 0 ]; then
    publish_smoke_result 1
  elif [ "$SMOKE_STATUS" = "passed" ]; then
    publish_smoke_result 0
  fi
  case "$SMOKE_STATUS" in
    skipped)       publish_smoke_skipped 1 ;;
    passed|failed) publish_smoke_skipped 0 ;;
  esac
  return $smoke_rc
}

# --- Write deployment manifest ---
# Provenance record (finding 7f42ae86): after a successful run, capture what
# is actually running so it can be READ rather than recalled from scrollback.
# Written to deployment-manifest.json at the repo root; that path is gitignored
# via the `deployment-*.json` rule in .gitignore, so it never gets committed.
write_manifest() {
  local manifest_file="deployment-manifest.json"
  local deployer
  deployer=$(aws sts get-caller-identity --query 'Arn' --output text ${AWS_PROFILE:+--profile $AWS_PROFILE} 2>/dev/null || echo "unknown")

  # Build a JSON array of the concrete stack names this run targeted.
  local stacks_json="[]"
  local names
  names=$(resolve_deployed_stack_names)
  if [ -n "$names" ]; then
    stacks_json=$(printf '%s\n' "$names" | awk 'NF{printf "%s\"%s\"", (c++?",":""), $0} END{print ""}')
    stacks_json="[${stacks_json}]"
  fi

  local expected_ref_json="null"
  [ -n "${EXPECT_REF:-}" ] && expected_ref_json="\"${EXPECT_REF}\""

  # CIT-610: point at the mode parameter snapshot when this run wrote one.
  local mode_snapshot_line=""
  if [ "${MODE_SNAPSHOT_WRITTEN:-false}" = "true" ]; then
    mode_snapshot_line=$'\n'"  \"mode_parameters_snapshot\": \"${MODE_SNAPSHOT_FILE}\","
  fi

  cat > "$manifest_file" <<EOF
{
  "started_at": "${DEPLOY_STARTED_AT:-unknown}",
  "completed_at": "$(date -u +%Y-%m-%dT%H:%M:%SZ)",
  "environment": "$ENVIRONMENT",
  "region": "$CDK_DEFAULT_REGION",
  "account": "$CDK_DEFAULT_ACCOUNT",
  "git_sha": "$GIT_SHA",
  "git_full_sha": "${GIT_FULL_SHA:-unknown}",
  "git_branch": "$GIT_BRANCH",
  "git_dirty": "$GIT_DIRTY",
  "expected_ref": ${expected_ref_json},
  "deployer": "$deployer",
  "deploy_mode": "$DEPLOY_MODE",
  "smoke": "${SMOKE_STATUS:-not_run}",${mode_snapshot_line}
  "stacks": ${stacks_json}
}
EOF
  ok "Deployment manifest written to $manifest_file (gitignored)"
}

# --- Expected-ref gate (finding 7f42ae86 — provenance) ---
# Cross-checks the ref the operator INTENDED against the ref actually resolved
# from HEAD, so a deploy from the wrong clone/branch cannot proceed silently.
#   - EXPECT_REF set: accept a branch name, a full sha, or a short/prefix sha;
#     normalise, compare, and ABORT (naming both) on mismatch.
#   - EXPECT_REF empty: print the resolved branch+short sha BEFORE any CDK work
#     and require an interactive y/N confirmation. If stdin is NOT a TTY (an
#     unattended run), REFUSE rather than hang — an unattended deploy must never
#     silently proceed without the operator having named the intended ref.
verify_expected_ref() {
  local expected="${1:-}"
  local branch full_sha short_sha
  branch=$(git rev-parse --abbrev-ref HEAD 2>/dev/null || echo "unknown")
  full_sha=$(git rev-parse HEAD 2>/dev/null || echo "unknown")
  short_sha=$(git rev-parse --short HEAD 2>/dev/null || echo "unknown")

  if [ -n "$expected" ]; then
    # Normalise a fully-qualified ref down to its short name for comparison.
    local norm="${expected#refs/heads/}"
    norm="${norm#refs/tags/}"
    if [ "$norm" = "$branch" ] || [ "$norm" = "$full_sha" ] || [ "$norm" = "$short_sha" ]; then
      ok "Expected-ref check passed: HEAD is ${branch}@${short_sha} (matches --expect-ref '${expected}')"
      return 0
    fi
    # Allow an abbreviated/extended sha: expected is a case-insensitive prefix
    # of the full sha (and looks like a hex sha of at least 4 chars).
    if [[ "$norm" =~ ^[0-9a-fA-F]{4,40}$ ]]; then
      local norm_lc full_lc
      norm_lc=$(printf '%s' "$norm" | tr 'A-F' 'a-f')
      full_lc=$(printf '%s' "$full_sha" | tr 'A-F' 'a-f')
      if [ "${full_lc#"$norm_lc"}" != "$full_lc" ]; then
        ok "Expected-ref check passed (sha prefix): HEAD ${short_sha} matches --expect-ref '${expected}'"
        return 0
      fi
    fi
    err "Expected-ref MISMATCH — refusing to deploy."
    err "  --expect-ref requested: ${expected}"
    err "  resolved HEAD:          ${branch}@${short_sha} (${full_sha})"
    err "This clone's HEAD is not the ref you intended to deploy (finding 7f42ae86). Check out the intended ref, or correct --expect-ref."
    return 1
  fi

  # No --expect-ref supplied.
  warn "No --expect-ref supplied. Resolved deploy target: ${branch}@${short_sha}"
  if [ -t 0 ]; then
    printf 'Proceed deploying %s@%s to environment "%s"? [y/N] ' "$branch" "$short_sha" "${ENVIRONMENT:-?}"
    local reply=""
    read -r reply || true
    case "$reply" in
      y|Y|yes|YES|Yes)
        ok "Operator confirmed deploy of ${branch}@${short_sha}"
        return 0
        ;;
      *)
        err "Operator declined confirmation — aborting."
        return 1
        ;;
    esac
  fi
  err "No --expect-ref and stdin is not a TTY — refusing to deploy unattended (finding 7f42ae86)."
  err "Re-run with --expect-ref ${branch} (or --expect-ref ${short_sha}) to name the intended ref explicitly."
  return 1
}

# --- Tree-state gate (dirty / divergence) ---
# Two distinct checks, each with an explicit refuse-vs-warn rationale:
#   1. DIRTY working tree -> REFUSE (override: --allow-dirty -> loud WARN).
#      Why refuse: a dirty tree corresponds to NO commit, so the git_sha the
#      success banner and provenance manifest record would misrepresent what is
#      actually running (finding 7f42ae86). --allow-dirty proceeds but the
#      manifest records git_dirty=dirty so the lie is at least on the record.
#   2. HEAD is NOT an ancestor of origin/main AND no --expect-ref -> REFUSE.
#      Why refuse: this is the exact finding-9c92a738 shape — deploying a
#      divergent branch can silently reconcile away stateful resources added on
#      OTHER unmerged branches. Supplying --expect-ref is the operator
#      explicitly asserting "yes, deploy this divergent ref on purpose", which
#      downgrades it to a loud WARN (the deletion gate remains the backstop).
check_tree_state() {
  local expected="${1:-}"
  local allow_dirty="${2:-false}"
  local allow_untracked="${3:-false}"

  local dirty="clean"
  if ! git diff --quiet 2>/dev/null || ! git diff --cached --quiet 2>/dev/null; then
    dirty="dirty"
  fi

  if [ "$dirty" = "dirty" ]; then
    if [ "$allow_dirty" = "true" ]; then
      warn "Working tree is DIRTY and --allow-dirty was supplied — proceeding; provenance manifest will record git_dirty=dirty."
    else
      err "Working tree is DIRTY — refusing to deploy."
      err "A dirty tree corresponds to no commit, so the recorded provenance sha would misrepresent what is running (finding 7f42ae86)."
      err "Commit or stash your changes, or pass --allow-dirty to deploy anyway (recorded as dirty)."
      return 1
    fi
  fi

  # E23-d: refuse non-ignored untracked files — they indicate uncommitted
  # work that the deploy would silently omit, misrepresenting the state.
  local untracked_files
  untracked_files=$(git status --porcelain 2>/dev/null | grep '^??' || true)
  if [ -n "$untracked_files" ]; then
    if [ "$allow_untracked" = "true" ]; then
      warn "--allow-untracked supplied — proceeding despite untracked files."
    else
      err "Non-ignored untracked files detected — refusing to deploy."
      err "These files are not committed and will be absent from the deployed artifact:"
      echo "$untracked_files" | while IFS= read -r line; do
        err "  ${line#\?\? }"
      done
      err "Commit, .gitignore, or remove them, or pass --allow-untracked to proceed anyway."
      return 1
    fi
  fi

  # Divergence check: only meaningful if origin/main is resolvable.
  local divergent="false"
  if git rev-parse --verify -q origin/main >/dev/null 2>&1; then
    if ! git merge-base --is-ancestor HEAD origin/main 2>/dev/null; then
      divergent="true"
    fi
  else
    warn "origin/main not resolvable — skipping divergence (ancestry) check."
  fi

  if [ "$divergent" = "true" ]; then
    if [ -n "$expected" ]; then
      warn "HEAD is NOT an ancestor of origin/main (divergent branch), but --expect-ref '${expected}' was supplied — proceeding on an explicit ref."
      warn "Divergent-branch deploys can reconcile away stateful resources added on OTHER unmerged branches (finding 9c92a738); the deletion gate is your backstop."
    else
      err "HEAD is NOT an ancestor of origin/main (divergent branch) and no --expect-ref was supplied — refusing."
      err "This is the finding-9c92a738 shape: deploying a divergent branch can silently DELETE stateful resources added on other unmerged branches."
      err "If this divergent deploy is intentional, re-run with --expect-ref <branch|sha> to assert it explicitly."
      return 1
    fi
  fi
  return 0
}

# --- Parse cdk diff output for resource DELETIONS ---
# CDK renders a REMOVED RESOURCE as a line anchored at column 1 whose marker
# is immediately followed by a CloudFormation type token, e.g.:
#   [-] AWS::DynamoDB::Table SmokeTable citadelsmoke0AB12CD3 destroy
#
# It ALSO reuses the same "[-]" glyph, indented, for every removed-VALUE line
# inside an unrelated "[~] <Resource>" (modified) block — property diffs,
# nested JSON/array fragments (IAM Statement Changes tables render literal
# `"Resource": {` / `"Fn::ImportValue": ...` / closing `}` lines this way
# too), Lambda asset .S3Key hash swaps, layer-version ARN bumps, etc. Those
# are NOT deletions and must never trip this gate (finding: PR #90 shipped
# `^[[:space:]]*\[-\][[:space:]]`, which matched the indented case and
# false-positived on every ordinary deploy).
#
# Anchor to column 1 AND require a CloudFormation type token
# ("Namespace::Service::Type", e.g. AWS::DynamoDB::Table or
# Custom::MyResource) immediately after the marker — that shape only ever
# appears on cdk's own top-level resource-removal line, never inside a
# nested property diff. Verified against a live 9-stack diff for this repo
# (see incident notes) containing zero genuine deletions and dozens of
# indented [-] property lines: the old pattern matched all of them, this one
# matches none.
#
# Echoes one "<Type> <Name...>" per deleted resource (marker stripped). Emits
# nothing when there are no deletions.
#
# NOTE on the parsing approach itself: `cdk diff` has no machine-readable
# diff mode (`--json` only affects the printed template, not the diff), so
# this is inherently regex-over-text and will always be one rendering change
# away from breaking. The authoritative alternative is a changeset-based
# gate — synth, `aws cloudformation create-change-set` + `describe-change-
# set`, and inspect the structured `Changes[].ResourceChange.Action ==
# "Remove"` list instead of parsing cdk's pretty-printer output. Not built
# here (out of scope for this fix); the next person hitting a false
# positive/negative in this function should reach for that instead of
# patching the regex further.
extract_cdk_deletions() {
  local diff_text="$1"
  # Strip ANSI colour escapes first (cdk diff colourizes the [-] marker red),
  # then match column-1 "[-] <Type>::<Type>::<Type>" resource-removal lines.
  printf '%s\n' "$diff_text" \
    | sed -E 's/\x1b\[[0-9;]*[mK]//g' \
    | grep -E '^\[-\][[:space:]]+[A-Za-z0-9]+::' \
    | sed -E 's/^\[-\][[:space:]]+//'
}

# --- Deletion gate (finding 9c92a738) — FAIL CLOSED ---
# Args: <diff_text> <allow_deletions:true|false> <diff_ok:true|false>
# REFUSES (return 1) when the diff shows resource deletions and --allow-deletions
# was not passed. If the diff is empty or cdk diff failed (diff_ok!=true), also
# REFUSES: we cannot PROVE the deploy performs no deletions, so we fail closed
# rather than assume none.
deletion_gate() {
  local diff_text="$1"
  local allow_deletions="${2:-false}"
  local diff_ok="${3:-true}"

  # Is the diff effectively empty (whitespace only)? Test it with a single
  # grep (early-exit) rather than expanding "${diff_text//[[:space:]]/}". That
  # global pattern substitution with a character class over a large (hundreds-
  # of-KB) real 9-stack cdk diff degrades pathologically — measured 100% CPU
  # for 5h17m with no output, and SIGINT could not land because bash only
  # handles signals between commands. grep is linear and stops at the first
  # non-whitespace byte.
  #
  # Use a here-string, NOT `printf '%s' "$diff_text" | grep -q`: the script
  # runs under `set -o pipefail`, and grep -q closes the pipe on its first
  # match, so printf is killed by SIGPIPE (rc 141) and pipefail reports the
  # whole pipeline as FAILED even though grep matched — which would flip this
  # test and wrongly fail-close on every non-empty diff. A here-string has no
  # writer process to receive SIGPIPE, so grep's own status is authoritative.
  #
  # Never reintroduce a ${var//...} (or any other pattern-expansion operator)
  # over the captured diff — such patterns degrade pathologically on large diffs
  # (measured: 100% CPU for 5h17m with no output). Use grep instead; it is
  # linear and terminates early. See large-diff performance regression case in
  # scripts/test-deploy-sh.sh.
  local has_content=false
  if grep -q '[^[:space:]]' <<< "$diff_text"; then
    has_content=true
  fi
  if [ "$diff_ok" != "true" ] || [ "$has_content" != "true" ]; then
    err "Deletion gate: cdk diff output is empty or could not be parsed — refusing (fail-closed)."
    err "Cannot prove this deploy performs no resource deletions; re-run once 'cdk diff' succeeds with parseable output."
    return 1
  fi

  local deletions
  deletions=$(extract_cdk_deletions "$diff_text")
  if [ -z "$deletions" ]; then
    ok "Deletion gate: cdk diff shows no resource deletions."
    return 0
  fi

  err "Deletion gate: this deploy will DELETE the following resource(s):"
  local line
  while IFS= read -r line; do
    [ -n "$line" ] && err "  DELETE → ${line}"
  done <<< "$deletions"

  if [ "$allow_deletions" = "true" ]; then
    warn "--allow-deletions supplied — proceeding despite the deletions listed above."
    return 0
  fi
  err "Refusing. If these deletions are intended, re-run with --allow-deletions."
  err "Finding 9c92a738: a divergent-branch deploy can silently reconcile away stateful resources — confirm every name above is truly disposable first."
  return 1
}

# Classify HARD replacement lines in `cdk diff` output. A hard replacement is
# a column-1 "[~] ..." resource line ending in the word "replace", or any line
# carrying cdk's "(requires replacement)" property annotation. The softer
# "may be replaced" annotation (conditional replacement) is deliberately NOT
# matched — it fires on ordinary property edits and would make the gate noisy.
#
# The diff is parsed as blocks: every column-1 line resets the current resource
# type, and a "[..] AWS::X::Y ..." header sets it from its second field.
# Indented child lines belong to the most recent header. Replacements of
# AWS::Lambda::LayerVersion and AWS::Lambda::Version (the header line AND its
# child "(requires replacement)" lines) are BENIGN: both types are immutable
# and versioned, so a content change publishes a new version and CloudFormation
# retires the old one without losing state. Everything else stays HARD.
# Args: <hard|benign> <diff_text>
_classify_cdk_replacements() {
  local want="$1" diff_text="$2"
  printf '%s\n' "$diff_text" \
    | sed -E 's/\x1b\[[0-9;]*[mK]//g' \
    | awk -v want="$want" '
        /^\[/ { rtype = ""; if ($2 ~ /^AWS::/) rtype = $2 }
        !/^\[/ && /^[^ \t]/ { rtype = "" }
        {
          is_repl = ($0 ~ /^\[~\].* replace$/) || ($0 ~ /\(requires replacement\)/)
          if (!is_repl) next
          benign = (rtype == "AWS::Lambda::LayerVersion" || rtype == "AWS::Lambda::Version")
          if ((want == "benign") == benign) print
        }'
}

# HARD replacement lines (gated). Output is empty when there are none.
extract_cdk_replacements() {
  _classify_cdk_replacements hard "$1"
}

# BENIGN immutable-version replacement lines (reported, never gated).
extract_cdk_benign_replacements() {
  _classify_cdk_replacements benign "$1"
}

# --- Replacement gate — sibling of deletion_gate ---
# Args: <diff_text> <allow_replacements:true|false>
# REFUSES (return 1) when the diff shows a HARD resource replacement and
# --allow-replacements was not passed. Replacements of immutable-version types
# (AWS::Lambda::LayerVersion, AWS::Lambda::Version) are printed as NOTE lines
# and not counted. A replacement deletes the old physical
# resource (the custom-named KbCollection replacement rolled back
# citadel-services-dev on 2026-10-02), so it is gated like a deletion. Empty /
# failed diffs are already refused by deletion_gate, which runs first.
replacement_gate() {
  local diff_text="$1"
  local allow_replacements="${2:-false}"

  local benign line
  benign=$(extract_cdk_benign_replacements "$diff_text")
  if [ -n "$benign" ]; then
    while IFS= read -r line; do
      [ -n "$line" ] && echo "NOTE (benign immutable-version replace) → ${line}" | tee -a "$DEPLOY_LOG"
    done <<< "$benign"
  fi

  local replacements
  replacements=$(extract_cdk_replacements "$diff_text")
  if [ -z "$replacements" ]; then
    ok "Replacement gate: cdk diff shows no hard resource replacements."
    return 0
  fi

  err "✗ Hard replacement detected"
  while IFS= read -r line; do
    [ -n "$line" ] && err "  REPLACE → ${line}"
  done <<< "$replacements"

  if [ "$allow_replacements" = "true" ]; then
    warn "--allow-replacements supplied — proceeding despite the replacements listed above."
    return 0
  fi
  err "Refusing. If these replacements are intended, re-run with --allow-replacements."
  return 1
}

# --- Resolve the concrete stack names this run will deploy ---
# Mirrors the DEPLOY_MODE switch in main so the provenance manifest records
# WHICH stacks were targeted, not just the mode string.
resolve_deployed_stack_names() {
  local env="$ENVIRONMENT"
  case "$DEPLOY_MODE" in
    all)
      printf '%s\n' ${KNOWN_STACKS[@]+"${KNOWN_STACKS[@]/%/-$env}"}
      ;;
    backend)
      local s
      for s in ${KNOWN_STACKS[@]+"${KNOWN_STACKS[@]}"}; do
        # The edge stack only serves the frontend; it travels with it.
        [ "$s" = "citadel-frontend" ] && continue
        [ "$s" = "citadel-edge" ] && continue
        printf '%s\n' "${s}-${env}"
      done
      ;;
    frontend)
      printf '%s\n' "citadel-edge-${env}" "citadel-frontend-${env}"
      ;;
    single)
      printf '%s\n' "$STACK_NAME"
      ;;
  esac
}

# --- Validate a positional stack-name argument ---
# Accepts ONLY an exact match against KNOWN_STACKS (bare name) or
# KNOWN_STACKS suffixed with "-$ENVIRONMENT". ENVIRONMENT itself is never
# read from a positional — it comes solely from backend/.env or the shell
# environment (see load_env), exactly as before this fix. A positional was
# never a supported way to set ENVIRONMENT; this function only tightens what
# a positional is allowed to mean (a single known stack), it does not add or
# remove any ENVIRONMENT-setting path.
#
# Echoes the matched stack name (with -$ENVIRONMENT suffix applied if the
# bare form was given) on success; returns 1 on no match.
is_known_stack_arg() {
  local arg="$1"
  local env="$2"
  local s
  for s in ${KNOWN_STACKS[@]+"${KNOWN_STACKS[@]}"}; do
    if [ "$arg" = "$s" ]; then
      echo "${s}-${env}"
      return 0
    fi
    if [ "$arg" = "${s}-${env}" ]; then
      echo "$arg"
      return 0
    fi
  done
  return 1
}

# --- Help ---
print_usage() {
  echo "Citadel Deployment Script"
  echo ""
  echo "Synthesises the CDK app once into backend/cdk.out, then reuses the"
  echo "cloud assembly for diff, stack-coverage verification, and every deploy."
  echo ""
  echo "Usage: ./deploy.sh [options] [stack-name]"
  echo ""
  echo "  stack-name must exactly match one of the known stacks (bare name or"
  echo "  <name>-\$ENVIRONMENT). ENVIRONMENT itself is never read from a"
  echo "  positional — it comes only from backend/.env or the shell environment."
  echo ""
  echo "Options:"
  echo "  --all                Deploy all stacks (default)"
  echo "  --backend-only       Deploy all non-frontend stacks (backend + projects + registry + services + gateway + governance + arbiter + telemetry)"
  echo "  --frontend-only      Deploy the frontend stack and the edge (CloudFront WAF, us-east-1) stack it reads"
  echo "  --skip-frontend      Skip frontend build"
  echo "  --skip-backend       Skip backend build"
  echo "  --profile <name>     Use specific AWS profile"
  echo "  --dry-run            Preview changes only (cdk diff)"
  echo "  --no-verify          Skip post-deploy health checks and the post-deploy smoke"
  echo "  --expect-ref <ref>   Abort unless HEAD resolves to <ref> (branch name, full or short sha)"
  echo "  --allow-deletions    Proceed even if cdk diff shows resource DELETIONS (default: refuse)"
  echo "  --allow-failed-stack-delete Delete a stack left in ROLLBACK_COMPLETE or DELETE_FAILED so it can be deployed again (default: refuse; --allow-deletions does not override it)"
  echo "  --allow-replacements Proceed even if cdk diff shows hard resource REPLACEMENTS (default: refuse; Lambda layer/version replacements are not gated)"
  echo "  --allow-unbounded-roles Deploy the gateway and arbiter stacks even if minted roles lack their permissions boundary (default: refuse)"
  echo "  --allow-unsnapshotted-mode-parameters Proceed even if the diff deletes a mode parameter whose value could not be read beforehand (default: refuse; --allow-deletions does not override it)"
  echo "  --allow-dirty        Proceed even if the working tree is dirty (default: refuse)"
  echo "  --allow-untracked    Proceed even if non-ignored untracked files exist (default: refuse)"
  echo "  --admin-email <addr> Admin email for initial user (overrides ADMIN_EMAIL env var)"
  echo "  --help               Show this help message"
}

# --help/-h entry point: print usage and exit 0.
show_help() {
  print_usage
  exit 0
}

# --- Testability seam ---
# `DEPLOY_SH_SOURCE_ONLY=1 source deploy.sh` defines every function above
# and then returns here without running the main flow below, so a test
# harness can source this file and call functions (ensure_api_key_pepper,
# deploy_stack, classify_deploy_failure, cdk_diff, ...) directly with faked
# PATH binaries. Default (unset/non-"1") behaviour is byte-for-byte
# unchanged — this guard is a pure no-op unless the env var is explicitly set.
if [ "${DEPLOY_SH_SOURCE_ONLY:-}" = "1" ]; then
  return 0 2>/dev/null || exit 0
fi

# --- Main ---
STACK_NAME=""
STACK_NAME_RAW=""
AWS_PROFILE=""
DEPLOY_MODE="all"
SKIP_FRONTEND_BUILD=false
SKIP_BACKEND_BUILD=false
DRY_RUN=false
NO_VERIFY=false
ADMIN_EMAIL_ARG=""
EXPECT_REF=""
ALLOW_DELETIONS=false
ALLOW_FAILED_STACK_DELETE=false
ALLOW_REPLACEMENTS=false
ALLOW_UNBOUNDED_ROLES=false
ALLOW_UNSNAPSHOTTED_MODE_PARAMETERS=false
ALLOW_DIRTY=false
ALLOW_UNTRACKED=false
DEPLOY_STARTED_AT="$(date -u +%Y-%m-%dT%H:%M:%SZ)"

while [[ $# -gt 0 ]]; do
  case $1 in
    --help|-h)        show_help ;;
    --all)            DEPLOY_MODE="all"; shift ;;
    --backend-only)   DEPLOY_MODE="backend"; SKIP_FRONTEND_BUILD=true; shift ;;
    --frontend-only)  DEPLOY_MODE="frontend"; SKIP_BACKEND_BUILD=true; shift ;;
    --skip-frontend)  SKIP_FRONTEND_BUILD=true; shift ;;
    --skip-backend)   SKIP_BACKEND_BUILD=true; shift ;;
    --profile)        AWS_PROFILE="$2"; shift 2 ;;
    --dry-run)        DRY_RUN=true; shift ;;
    --no-verify)      NO_VERIFY=true; shift ;;
    --expect-ref)     EXPECT_REF="$2"; shift 2 ;;
    --allow-deletions) ALLOW_DELETIONS=true; shift ;;
    --allow-failed-stack-delete) ALLOW_FAILED_STACK_DELETE=true; shift ;;
    --allow-replacements) ALLOW_REPLACEMENTS=true; shift ;;
    --allow-unbounded-roles) ALLOW_UNBOUNDED_ROLES=true; shift ;;
    --allow-unsnapshotted-mode-parameters) ALLOW_UNSNAPSHOTTED_MODE_PARAMETERS=true; shift ;;
    --allow-dirty)    ALLOW_DIRTY=true; shift ;;
    --allow-untracked) ALLOW_UNTRACKED=true; shift ;;
    --admin-email)    ADMIN_EMAIL_ARG="$2"; shift 2 ;;
    -*)
      echo "Unknown argument: $1" >&2
      echo "" >&2
      print_usage >&2
      exit 2 ;;
    *)
      if [ -n "$STACK_NAME_RAW" ]; then
        echo "Unknown argument: $1 (only one stack-name positional is accepted)" >&2
        echo "" >&2
        print_usage >&2
        exit 2
      fi
      STACK_NAME_RAW="$1"
      shift ;;
  esac
done

header "Citadel Deployment"

# Load and validate environment
load_env "backend/.env"
validate_env
capture_git_info

# --- Positional stack-name validation ---
# Must exactly match a KNOWN_STACKS entry (bare or -$ENVIRONMENT suffixed).
# ENVIRONMENT is resolved above from backend/.env / shell env only — a
# positional has never set it and does not start now. Any other positional
# is rejected here rather than silently treated as a stack or an environment.
if [ -n "$STACK_NAME_RAW" ]; then
  if STACK_NAME="$(is_known_stack_arg "$STACK_NAME_RAW" "$ENVIRONMENT")"; then
    DEPLOY_MODE="single"
  else
    echo "Unknown argument: $STACK_NAME_RAW (not a known stack for environment '$ENVIRONMENT')" >&2
    echo "" >&2
    print_usage >&2
    exit 2
  fi
fi

# --- Provenance & divergence gates (findings 7f42ae86, 9c92a738) ---
# Run BEFORE any expensive build/synth so a wrong-clone / wrong-branch /
# divergent / dirty deploy fails fast, and so an unattended run without an
# explicit intended ref can never silently proceed.
if ! verify_expected_ref "$EXPECT_REF"; then
  exit 1
fi
if ! check_tree_state "$EXPECT_REF" "$ALLOW_DIRTY" "$ALLOW_UNTRACKED"; then
  exit 1
fi

[ -n "${AWS_PROFILE:-}" ] && { export AWS_PROFILE; ok "AWS Profile: $AWS_PROFILE"; } || unset AWS_PROFILE

# Resolve FRONTEND_ORIGIN (env override, else auto-discover from the
# frontend stack's output) before CDK synth/deploy so it's exported for cdk.
resolve_frontend_origin

# Pre-flight: ensure container runtime is available (needed for PythonFunction bundling)
DOCKER_CMD="${CDK_DOCKER:-docker}"
if ! command -v "$DOCKER_CMD" &>/dev/null; then
  err "Container runtime '$DOCKER_CMD' not found. Install Docker or Finch, or set CDK_DOCKER."
  exit 1
fi
if [ "$DOCKER_CMD" = "finch" ]; then
  if ! finch vm status 2>/dev/null | grep -qi "running"; then
    warn "Finch VM is not running. Starting it now..."
    finch vm start
    # Wait for VM to be ready
    retries=0
    while ! finch vm status 2>/dev/null | grep -qi "running"; do
      sleep 2
      retries=$((retries + 1))
      if [ $retries -ge 30 ]; then
        err "Finch VM failed to start after 60s. Run 'finch vm start' manually."
        exit 1
      fi
    done
    ok "Finch VM started"
  else
    ok "Finch VM running"
  fi
else
  if ! perl -e 'alarm 15; exec @ARGV' $DOCKER_CMD info &>/dev/null; then
    err "Docker daemon is not responding — restart Docker Desktop and retry"
    exit 1
  fi
  ok "Container runtime: $DOCKER_CMD"
fi

# CIT-616: CDK must be bootstrapped in the home region and, when the edge stack
# is in scope, in its region (us-east-1). Fail in seconds, before any build,
# rather than after the backend stacks have deployed. Read-only, so it also
# runs under --dry-run.
check_cdk_bootstrap_regions

# Build phase
if [ "$SKIP_FRONTEND_BUILD" = false ]; then
  build_frontend
else
  warn "Skipping frontend build"
fi

if [ "$SKIP_BACKEND_BUILD" = false ]; then
  build_backend
else
  warn "Skipping backend build"
fi

# CDK synthesis requires backend node_modules AND dist/ even when --skip-backend
# (CDK runs `node dist/bin/app.js` which imports from node_modules)
# Check for a known critical dep rather than just the directory existing
if [ ! -f "backend/node_modules/source-map-support/register.js" ]; then
  log "Installing backend dependencies (required for CDK)..."
  pushd backend > /dev/null
  npm ci --prefer-offline 2>&1 | tail -1
  popd > /dev/null
fi
if [ ! -d "backend/dist" ]; then
  log "Building backend TypeScript (required for CDK synthesis)..."
  pushd backend > /dev/null
  npm run build 2>&1 | tee -a "$DEPLOY_LOG"
  popd > /dev/null
fi

# CDK synthesizes ALL stacks even when deploying one — ensure frontend/build exists
# so FrontendStack's BucketDeployment source doesn't fail during synth
if [ ! -d "frontend/build" ]; then
  log "Creating placeholder frontend/build (required for CDK synthesis)..."
  mkdir -p frontend/build
  echo "<html><body>placeholder</body></html>" > frontend/build/index.html
fi

# Ensure the API-key HMAC pepper exists before any stack deploys (idempotent)
ensure_api_key_pepper

# CIT-610: record the mode parameters before a deploy that can migrate them.
if mode_snapshot_in_scope; then
  snapshot_mode_parameters
fi

# Synthesise once — all subsequent cdk commands reuse backend/cdk.out
cdk_synth_once

# Recurrence guard: abort if this script's stack list has drifted from bin/app.ts
verify_stack_coverage

# Diff / dry-run
cdk_diff

# Verify CDK is targeting the correct region (AWS_DEFAULT_REGION was set in validate_env)
ok "Deploy target: account=$CDK_DEFAULT_ACCOUNT region=$AWS_DEFAULT_REGION"

if [ "$DRY_RUN" = true ]; then
  ok "Dry run complete — no changes deployed"
  exit 0
fi

# --- Mode parameter gate (CIT-610) — FAIL CLOSED ---
# Refuses when the diff deletes a mode parameter whose value the snapshot could
# not read. Runs before the deletion gate and is NOT lifted by --allow-deletions.
if ! check_mode_parameter_deletions "$(cdk_diff_text)" "$ALLOW_UNSNAPSHOTTED_MODE_PARAMETERS"; then
  exit 1
fi

# --- Deletion gate (finding 9c92a738) — FAIL CLOSED ---
# Parse the cdk diff captured just above for resource DELETIONS and REFUSE
# (naming each resource) unless --allow-deletions was passed. If the diff is
# empty or failed, refuse rather than assume no deletions.
diff_ok="true"
[ "${CDK_DIFF_RC:-1}" -eq 0 ] || diff_ok="false"
if ! deletion_gate "$(cdk_diff_text)" "$ALLOW_DELETIONS" "$diff_ok"; then
  exit 1
fi

# --- Replacement gate — sibling of the deletion gate ---
# Parse the same cdk diff for HARD resource REPLACEMENTS ("[~] ... replace" or
# "(requires replacement)") and REFUSE unless --allow-replacements was passed.
if ! replacement_gate "$(cdk_diff_text)" "$ALLOW_REPLACEMENTS"; then
  exit 1
fi

# Deploy phase
case "$DEPLOY_MODE" in
  all)      deploy_all_stacks ;;
  backend)
    deploy_stack "citadel-backend-$ENVIRONMENT"
    # CIT-612: refuse the grant-bearing stacks (gateway, arbiter) while minted
    # roles lack their permissions boundary; the stacks that mint no roles
    # still deploy, then the run fails.
    BOUNDARIES_OK=true
    preflight_minted_role_boundaries || BOUNDARIES_OK=false
    deploy_stack "citadel-projects-$ENVIRONMENT"
    deploy_stack "citadel-registry-$ENVIRONMENT"
    deploy_stack "citadel-services-$ENVIRONMENT"
    if [ "$BOUNDARIES_OK" = true ]; then
      deploy_stack "citadel-gateway-$ENVIRONMENT"
    else
      warn "Skipping gateway — minted roles lack their permissions boundary"
    fi
    deploy_stack "citadel-governance-$ENVIRONMENT"
    if [ "$BOUNDARIES_OK" = true ]; then
      deploy_stack "citadel-arbiter-$ENVIRONMENT"
      deploy_stack "citadel-telemetry-$ENVIRONMENT"
    else
      warn "Skipping arbiter and telemetry — minted roles lack their permissions boundary"
      err "Failed stacks: gateway arbiter telemetry (not deployed: permissions boundary preflight)"
      exit 1
    fi
    ;;
  frontend)
    # Edge first: the frontend reads the CloudFront web ACL ARN from it.
    deploy_stack "citadel-edge-$ENVIRONMENT"
    deploy_stack "citadel-frontend-$ENVIRONMENT"
    ;;
  single)
    # CIT-612: the arbiter and gateway stacks carry the role-minting grants.
    if ! gate_single_stack_boundaries "$STACK_NAME"; then
      exit 1
    fi
    deploy_stack "$STACK_NAME" "true"
    ;;
esac

# Post-deploy: the role gate fails closed when its mode parameter is absent
# (a migration deploy can remove it), and the governance and live-membership
# mode parameters read as strict, no cutoff or shadow when absent (CIT-558).
# A production-like environment also gets one reminder per mode parameter that
# still reads shadow or permissive (N7), and shadow or strict with no
# grandfathering cutoff gets a stamping reminder (G27). Warn only; never write
# them here.
if [ "$DEPLOY_MODE" = "all" ] || [ "$DEPLOY_MODE" = "backend" ]; then
  warn_if_role_gate_parameter_missing
  warn_if_governance_mode_parameters_missing
  warn_if_cutoff_missing
  warn_if_modes_still_shadow
fi

# Post-deploy: CloudFront invalidation + verification
if [ "$DEPLOY_MODE" = "all" ] || [ "$DEPLOY_MODE" = "frontend" ]; then
  # Extract distribution ID from CDK outputs
  if [ -f cdk-outputs.json ]; then
    DIST_ID=$(python3 -c "
import json
with open('cdk-outputs.json') as f:
    outputs = json.load(f)
stack = outputs.get('citadel-frontend-$ENVIRONMENT', {})
print(stack.get('CloudFrontDistributionId', ''))
" 2>/dev/null || echo "")

    if [ -n "$DIST_ID" ]; then
      invalidate_cloudfront "$DIST_ID"
      verify_frontend_bundle
    else
      warn "Could not extract CloudFront Distribution ID from outputs"
    fi
  fi

  if [ "$NO_VERIFY" = false ] && [ -f cdk-outputs.json ]; then
    FRONTEND_URL=$(python3 -c "
import json
with open('cdk-outputs.json') as f:
    outputs = json.load(f)
stack = outputs.get('citadel-frontend-$ENVIRONMENT', {})
print(stack.get('FrontendUrl', ''))
" 2>/dev/null || echo "")
    [ -n "$FRONTEND_URL" ] && health_check "$FRONTEND_URL"
  fi
fi

# Post-deploy smoke (CIT-561): all and backend modes only (frontend-only and
# single-stack deploys do not exercise the AppSync paths the smoke covers).
# A failing smoke fails the run. The stacks stay deployed (CloudFormation has
# already committed them); the manifest records smoke=failed, and the
# remediation is a fix-forward deploy or the Rollback workflow.
if [ "$DEPLOY_MODE" = "all" ] || [ "$DEPLOY_MODE" = "backend" ]; then
  if [ "$NO_VERIFY" = true ]; then
    SMOKE_STATUS="skipped"
    warn "Post-deploy smoke skipped (--no-verify)"
  elif ! run_post_deploy_smoke; then
    write_manifest
    err "Post-deploy smoke failed — the stacks are deployed but not verified. Manifest: deployment-manifest.json, report: $SMOKE_REPORT_FILE"
    exit 1
  fi
fi

# Write manifest
write_manifest

header "✅ Deployment Complete"
ok "Environment: $ENVIRONMENT | Git: $GIT_BRANCH@$GIT_SHA | Log: $DEPLOY_LOG"
