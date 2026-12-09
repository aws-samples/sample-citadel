# Release-Path Smoke Fixture — RUNBOOK

Dev-only. Never run this against `PROD` or `STAGING`. CI never runs this
harness against AWS: it is an opt-in, on-demand harness. The one CI test that
loads its code, `backend/test/release-smoke-harness-record-id.test.ts`,
replaces AppSync, Cognito and DynamoDB with in-memory fakes.

## Deployed names

Stacks are named `citadel-<stack>-<env>` (`backend/bin/app.ts`), for example
`citadel-backend-dev` and `citadel-governance-dev`. The class names
`BackendStack` and `GovernanceStack` are not stack names; `aws cloudformation`
calls with `BackendStack-dev` fail. The dev examples below use the `dev`
environment and the region that deployment uses (`us-west-2` in the
2026-12-08 run; the `edge` stack is the only one that lives in `us-east-1`).

## One-time operator setup (you must do this manually)

**These scripts NEVER create Cognito users, IAM roles, or any other
principal.** If the identity or credentials below are missing, every
script in this directory fails immediately with a message pointing back
here — it will not attempt to provision anything on your behalf.

### 1. Create the dedicated fixture Cognito user (once per dev pool)

Using an account that already has Cognito admin access to your dev user
pool. The commands below read `USER_POOL_ID` and `USER_POOL_CLIENT_ID`, which
step 3 exports but which you need first: take their values from the
`describe-stacks` outputs in step 2 and export them now. In a new
shell, export both again, plus `SMOKE_FIXTURE_USERNAME`, before the password
reset below:

```bash
export SMOKE_FIXTURE_USERNAME='smoke-release-fixture@example.invalid'  # an e-mail address, see below

aws cognito-idp admin-create-user \
  --user-pool-id "$USER_POOL_ID" \
  --username "$SMOKE_FIXTURE_USERNAME" \
  --user-attributes \
      Name=email,Value="$SMOKE_FIXTURE_USERNAME" \
      Name=email_verified,Value=true \
      Name="custom:role",Value=architect \
      Name="custom:organization",Value=SMOKE-RELEASE-FIXTURE-ORG \
  --message-action SUPPRESS

aws cognito-idp admin-set-user-password \
  --user-pool-id "$USER_POOL_ID" \
  --username "$SMOKE_FIXTURE_USERNAME" \
  --password '<choose a strong password>' \
  --permanent
```

**The username must be an e-mail address.** The user pool signs users in by
e-mail and has no separate username (`signInAliases` in
`backend/lib/backend-stack.ts`), so `admin-create-user --username
smoke-release-fixture` fails with `InvalidParameterException: Username should be
an email.` and creates nothing. Use the same address in `admin-create-user`
(username and `email` attribute), in `admin-set-user-password` and in
`SMOKE_FIXTURE_USERNAME`. The address above is a placeholder on the reserved
`example.invalid` domain; the operator chooses the real value, and it must not
be committed.

The password must meet the pool policy: at least 8 characters with an upper
case letter, a lower case letter, a digit and a symbol.

**The fixture password is not stored anywhere.** The harness never creates,
saves or logs it, and no file or secret in this repository holds it. It exists
only in the shell where you set `SMOKE_FIXTURE_PASSWORD`. If you no longer have
it, reset it; the user does not need to be recreated:

```bash
read -rs -p 'New fixture password: ' SMOKE_FIXTURE_PASSWORD && echo
export SMOKE_FIXTURE_PASSWORD
aws cognito-idp admin-set-user-password \
  --user-pool-id "$USER_POOL_ID" \
  --username "$SMOKE_FIXTURE_USERNAME" \
  --password "$SMOKE_FIXTURE_PASSWORD" \
  --permanent
```

`custom:role=architect` is the SAME grantee tier `release:cut` and
`release:promote` already require in `backend/src/utils/auth.ts` — this
is not a new role, it reuses the existing one. `--permanent` avoids a
`NEW_PASSWORD_REQUIRED` challenge on first `USER_PASSWORD_AUTH` login (a
challenge this harness does not handle, by design — see `env.ts`).

The deployed app client (`citadel-client-<env>`) already enables
`USER_PASSWORD_AUTH` (`authFlows.userPassword` in
`backend/lib/backend-stack.ts`); check before changing anything:

```bash
aws cognito-idp describe-user-pool-client \
  --user-pool-id "$USER_POOL_ID" --client-id "$USER_POOL_CLIENT_ID" \
  --query "UserPoolClient.ExplicitAuthFlows"
# expect ALLOW_USER_PASSWORD_AUTH in the list
```

Only if it is missing, enable it on the **existing** app client used for this
dev pool (do not create a new one). `update-user-pool-client` resets every
setting you do not repeat, so prefer fixing the stack to running it:

```bash
aws cognito-idp update-user-pool-client \
  --user-pool-id "$USER_POOL_ID" \
  --client-id "$USER_POOL_CLIENT_ID" \
  --explicit-auth-flows ALLOW_USER_PASSWORD_AUTH ALLOW_REFRESH_TOKEN_AUTH
```

### 2. Discover the remaining configuration values

From your dev deployment's CloudFormation outputs (read-only calls, no
writes):

```bash
aws cloudformation describe-stacks --stack-name citadel-backend-dev \
  --query "Stacks[0].Outputs"
# -> GraphQLApiUrl, UserPoolId, UserPoolClientId
```

The three tables are all in `citadel-backend-dev`, and their names are fixed
(`tableName` in `backend/lib/backend-stack.ts`), with no generated hash suffix:

| Variable                             | Table name                                   |
| ------------------------------------ | -------------------------------------------- |
| `EVAL_RUNS_TABLE`                    | `citadel-eval-runs-<env>`                    |
| `ENVIRONMENT_RELEASE_POINTERS_TABLE` | `citadel-environment-release-pointers-<env>` |
| `AGENT_RELEASES_TABLE`               | `citadel-agent-releases-<env>`               |

Do not look the names up with `describe-stack-resources`: in the 2026-12-08 dev
run it did not return the EvalRuns or pointers table as an
`AWS::DynamoDB::Table` resource. To confirm a table exists, use
`aws dynamodb describe-table --table-name <name>` (read-only).

`citadel-governance-dev` holds only `citadel-environment-release-pointer-history-<env>`,
which this harness does not use. The environment release pointers table is not
in the governance stack. `assert_dispatch_resolves.py` needs the pointers and
agent releases table names, and `run-smoke.ts` needs the eval runs and pointers
table names.

The governance-transcripts S3 bucket name (needed for `narrativeS3Uri`,
see `NARRATIVE_URI_ALLOWLIST` in `backend/src/utils/auth-event.ts`'s
sibling `execspec-resolver.ts`) follows the pattern
`citadel-governance-transcripts-<env>-<account>-<region>` — confirm the
exact name for your account/region rather than assuming it.

### 3. Export the environment

```bash
export AWS_REGION=us-west-2                  # the region of the dev deployment
export AWS_PROFILE=your-dev-profile          # scoped dev credentials only
export GRAPHQL_API_URL='https://....appsync-api...amazonaws.com/graphql'
export USER_POOL_ID='us-west-2_xxxxxxxxx'   # the region prefix matches AWS_REGION
export USER_POOL_CLIENT_ID='xxxxxxxxxxxxxxxxxxxxxxxxxx'
export SMOKE_FIXTURE_USERNAME='<the fixture e-mail address you created above>'
export SMOKE_FIXTURE_PASSWORD='<the password you set above, or the one you reset it to>'
export EVAL_RUNS_TABLE='citadel-eval-runs-dev'
export ENVIRONMENT_RELEASE_POINTERS_TABLE='citadel-environment-release-pointers-dev'
export AGENT_RELEASES_TABLE='citadel-agent-releases-dev'
export SMOKE_GOVERNANCE_TRANSCRIPTS_BUCKET_NAME='citadel-governance-transcripts-dev-123456789012-us-west-2'
```

If any of these is missing when you run a script, that script exits
immediately with a message naming exactly which variable is missing and
pointing back to this file — it never falls back to a guess.

## Running (only once the above is done)

```bash
cd scripts/smoke/release-path
npm install       # first time only — installs this directory's own,
                   # independently-pinned dependencies (see README.md's
                   # "Dependency pinning note")
npm run typecheck # tsc --noEmit, zero-execution sanity check

# Arrange + cut + promote (writes fixture rows + one release + one pointer
# move to your DEV deployment):
npm run smoke     # tsc into dist/, then node dist/run-smoke.js
# prints: [run-smoke] DONE. releaseId=<sha256 hex> agentTargetId=<recordId> ...
# agentTargetId is the fixture agent's registry-assigned recordId (the
# registry picks it, so it differs from the agent name).

# Read-only dispatch-side check (needs both values printed above).
# .venv-check/ is gitignored, so a fresh clone or worktree does not have it.
# Create it once, from the repository root; boto3 is the only package
# assert_dispatch_resolves.py needs:
#   python3 -m venv .venv-check
#   .venv-check/bin/pip install -r arbiter/supervisor/requirements.txt
../../../.venv-check/bin/python3 assert_dispatch_resolves.py --release-id <the releaseId printed above> --agent-target-id <the agentTargetId printed above>
# prints PASS: dispatch resolution RESOLVED to the expected release ...
```

Re-running `run-smoke.ts` is safe and expected — see README.md's
"Why exactly one AgentRelease row can ever exist" section. It always
converges to the same single release row; the pointer row's `version`
increments by 1 on each rerun, which the script itself asserts.

## What this does NOT cover (by design)

- It never runs the real eval-runner/judge pipeline — the `COMPLETED`
  `EvalRun` is seeded directly (see `fixtures.ts`'s module doc for why).
- It never flips governance enforcement to `strict`, and never asserts
  anything about dispatch actually being _blocked_ — only that resolution
  is observable in shadow/permissive mode.
- It never exercises the `ConcurrentPromotionError` race, cross-org
  rejection paths, rollback, or grandfathering.
- It never touches `STAGING` or `PROD` — every example above targets a
  `-dev` deployment; there is no environment switch to make it target
  anything else.

## Cleanup

There is no delete path (by design — `AgentReleasesTable` has no delete
operation anywhere in the codebase, and this repo's tables generally
don't support deletion of governance-relevant rows). The fixture rows are
permanently but obviously namespaced (`SMOKE-RELEASE-FIXTURE-*` /
`SMOKE-RELEASE-FIXTURE-ORG`) — see README.md's "Namespacing" section —
so they are trivially filterable out of any real report or audit.
