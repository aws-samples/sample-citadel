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

This step has four parts: create the user and set its password (1a), give it
an organisation and the `architect` and `project_manager` groups through admin
steps (1b), check the result (1c), and get the fixture agent's registry record
approved (1d). Part 1b is required. Without an organisation the harness stops
at its first AppSync call with `Organisation could not be determined for this
account` (2026-12-09 run). With only the `architect` group it stops at its
first write, `createProject`, with `project:create permission required`
(2026-12-09 run, second attempt): no single role covers every step.

Use an account that already has Cognito admin access to your dev user
pool. The commands below read `USER_POOL_ID` and `USER_POOL_CLIENT_ID`, which
step 3 exports but which you need first: take their values from the
`describe-stacks` outputs in step 2 and export them now. In a new
shell, export both again, plus `SMOKE_FIXTURE_USERNAME`, before the password
reset below.

#### 1a. Create the user and set its password

```bash
export SMOKE_FIXTURE_USERNAME='smoke-release-fixture@example.invalid'  # an e-mail address, see below

aws cognito-idp admin-create-user \
  --user-pool-id "$USER_POOL_ID" \
  --username "$SMOKE_FIXTURE_USERNAME" \
  --user-attributes \
      Name=email,Value="$SMOKE_FIXTURE_USERNAME" \
      Name=email_verified,Value=true \
  --message-action SUPPRESS
```

The command sets only the e-mail attributes. The user's `custom:organization`
attribute is written by `assignUserRole` in 1b. Setting it here, or setting
`custom:role`, has no effect on the token: since decision 00d40a31 (CIT-213)
neither attribute is read for authorisation. The organisation claim comes only
from a `UserOrgMembership` row and the role only from the Cognito group.

Then set a permanent password with the command under "The fixture password"
below. Do not put the password on a command line.

**The username must be an e-mail address.** The user pool signs users in by
e-mail and has no separate username (`signInAliases` in
`backend/lib/backend-stack.ts`), so `admin-create-user --username
smoke-release-fixture` fails with `InvalidParameterException: Username should be
an email.` and creates nothing. Use the same address in `admin-create-user`
(username and `email` attribute), in the password reset and in
`SMOKE_FIXTURE_USERNAME`. The address above is a placeholder on the reserved
`example.invalid` domain; the operator chooses the real value, and it must not
be committed.

The password must meet the pool policy: at least 8 characters with an upper
case letter, a lower case letter, a digit and a symbol.

**The fixture password is not stored anywhere.** The harness never creates,
saves or logs it, and no file or secret in this repository holds it. It exists
only in the shell where you set `SMOKE_FIXTURE_PASSWORD`. To set it the first
time, or to reset it when you no longer have it (the user does not need to be
recreated), run this in the same bash shell:

```bash
read -rs -p 'New fixture password: ' SMOKE_FIXTURE_PASSWORD && echo
export SMOKE_FIXTURE_PASSWORD
(
  umask 077
  reset_json="$(mktemp)"
  python3 -c 'import json, os; print(json.dumps({"UserPoolId": os.environ["USER_POOL_ID"], "Username": os.environ["SMOKE_FIXTURE_USERNAME"], "Password": os.environ["SMOKE_FIXTURE_PASSWORD"], "Permanent": True}))' > "$reset_json"
  aws cognito-idp admin-set-user-password --cli-input-json "file://$reset_json"
  rm -f "$reset_json"
)
```

The password is typed at a silent prompt, so it is not in shell history, and
it is not on any command line, so `ps` does not show it. It passes through the
environment of the `python3` process and through a temporary file readable only
by you, which the last line deletes. The AWS CLI v2 cannot take the request
from standard input (`--cli-input-json file:///dev/stdin` and
`file://<(...)` fail with `Invalid JSON received`, and nothing is sent), and
`--password` puts the value in argv, so the request goes through that
file. The last line deletes the file even when the `aws` call fails.

#### 1b. Give the user an organisation and the roles every step needs (admin step)

The harness's steps need permissions that no single tenant role holds. The
backend checks them in `backend/src/utils/auth.ts` (`hasPermission`) against the
token's `cognito:groups` claim only; the `admin` group holds all of them, and a
user in two groups holds the union of both.

| Harness step (file)                                             | Permission        | Groups that hold it        |
| --------------------------------------------------------------- | ----------------- | -------------------------- |
| `createProject` (`fixtures.ts`)                                 | `project:create`  | `project_manager`, `admin` |
| `createExecutionSpecification`, `approveExecutionSpecification` | `spec:approve`    | `architect`, `admin`       |
| `createEvalSuite`, `addEvalCase`                                | `eval:author`     | `architect`, `admin`       |
| `freezeEvalSuite`                                               | `eval:approve`    | `architect`, `admin`       |
| `cutAgentRelease` (`run-smoke.ts`)                              | `release:cut`     | `architect`, `admin`       |
| `promoteEnvironmentReleasePointer` (`run-smoke.ts`)             | `release:promote` | `architect`, `admin`       |

The list and read calls, `createAgentConfig` and `getEvalRun` need only an
organisation claim. The seeded `EvalRun` is written with the caller's AWS
credentials, not a Cognito role. `architect` does not hold `project:create`,
and `project_manager` holds none of the other five, so the fixture user needs
**both** `architect` and `project_manager` (or `admin`, which a smoke user
should not have). `env.ts` checks this after sign-in and, before any AppSync
call, stops with `Missing role: <group>` naming each group it lacks.

The organisation is a `UserOrgMembership` row. The pre-token-generation trigger
(`backend/src/lambda/pre-token-generation.ts`) mints the token's
`custom:organization` claim only from that row. Two admin calls give the user
everything.

First, the `assignUserRole` mutation (see
[`docs/TENANCY.md`](../../../docs/TENANCY.md), "Operator step: give the
platform admin a membership", route 2). One call writes the membership row,
puts the user in the `architect` group (and out of any other group), writes the
`custom:organization` display attribute and revokes the user's earlier sessions:

```graphql
mutation {
  assignUserRole(
    input: {
      userId: "<the fixture e-mail address>"
      role: "architect"
      organization: "SMOKE-RELEASE-FIXTURE-ORG"
    }
  ) {
    success
    message
  }
}
```

**Who can run it:** a platform admin, that is a user in the Cognito `admin`
group, signed in to the dev console or calling the dev AppSync API with its own
token. An `org-admin` cannot: it is refused for a target that has no membership
row, which is the case here. The fixture user cannot, and this harness never
runs it (it creates no principals and writes no membership). The owner runs or
authorises this step.

The organisation must exist first. `assignUserRole` checks the name against the
organisation table and refuses an unknown or deleted name before it changes
anything. If it answers that the organisation does not exist, a platform admin
creates it once with `createOrganization(input: { name:
"SMOKE-RELEASE-FIXTURE-ORG" })` (the console's Team > Organisations dialog
calls it). A deleted organisation's name can never be reused.

Second, add the `project_manager` group. `assignUserRole` keeps one group per
user, so this must come **after** it, and again after any later `assignUserRole`
call for this user, which removes the extra group:

```bash
aws cognito-idp admin-add-user-to-group \
  --user-pool-id "$USER_POOL_ID" --username "$SMOKE_FIXTURE_USERNAME" \
  --group-name project_manager
```

Undo it with `admin-remove-user-from-group` and the same arguments. The
membership row keeps `role: "architect"`. That matters in one case: when the
SSM parameter `/citadel/authz/live-membership/<env>` is `strict`, the write gate
on `createProject` judges the row's role instead of the token's groups, so the
`project_manager` group alone would not pass it. Check the parameter before the
run. If it is `strict`, the harness can only pass when
`SMOKE-RELEASE-FIXTURE-PROJECT` already exists **in the fixture organisation**:
it must be created by a user whose membership is in `SMOKE-RELEASE-FIXTURE-ORG`
and who holds `project_manager` or `admin`. The harness finds a project by name
among the projects of the fixture user's organisation (`listProjects`) and does
not call `createProject` when it exists. A project an admin created in another
organisation is invisible to `listProjects`, so `createProject` would run again
and be denied again, and `cutAgentRelease` takes the spec's organisation from
the project owner's membership, so it would refuse that project too. If no such
user is available, the run cannot pass until the owner moves live-membership to
`shadow`.

The harness signs in fresh on every run, so no further sign-in step is needed
after these calls.

#### 1c. Check the result (read-only)

```bash
aws cognito-idp admin-list-groups-for-user \
  --user-pool-id "$USER_POOL_ID" --username "$SMOKE_FIXTURE_USERNAME" \
  --query "Groups[].GroupName"
# expect both "architect" and "project_manager"

SUB="$(aws cognito-idp admin-get-user --user-pool-id "$USER_POOL_ID" \
  --username "$SMOKE_FIXTURE_USERNAME" \
  --query "UserAttributes[?Name=='sub'].Value | [0]" --output text)"
aws dynamodb get-item --table-name citadel-user-org-membership-dev \
  --key "{\"sub\": {\"S\": \"$SUB\"}}" --query "Item.orgName.S"
# expect "SMOKE-RELEASE-FIXTURE-ORG"
```

The harness also checks this itself: after it signs in, it refuses an ID token
that has no `custom:organization` claim, or whose groups do not cover the table
in 1b, and exits with a message pointing back here, before any AppSync call. It
reads the groups from the token, not from Cognito, so a group added a moment ago
shows only in a fresh sign-in (every run signs in fresh).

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

#### 1d. Approve the fixture agent's registry record (admin step, once)

`cutAgentRelease` refuses a registry record that is not `APPROVED` (`registry
record ... must be APPROVED to cut a release`). `arrange()` creates the fixture
agent's record through `createAgentConfig`, which submits it for approval. The
record becomes `APPROVED` at once only when the registry was deployed with
`registryAutoApproval=true`; the dev registry on 2026-12-09 was not, so the
record lands in `PENDING_APPROVAL` until an admin decides it
([`docs/AGENT_RECORDS.md`](../../../docs/AGENT_RECORDS.md), "Approvals"). The
harness never approves it: the decision is admin-only and `decidedBy` comes from
the caller's own token.

So on a registry without auto-approval, the first run creates the record and then
stops at `cutAgentRelease` with that message. An admin approves
`smoke-release-fixture-agent` on the console's `/approvals` page, and the next
run converges (re-runs find the record by name and reuse it). The first run's
other fixture rows stay in place and are reused.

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

Run these from `scripts/smoke/release-path`. `backend/package.json` also has an
`npm run smoke`, which is a different script (`backend/scripts/smoke/deployed-smoke.mjs`,
the post-deploy smoke) and does not run this harness.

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
