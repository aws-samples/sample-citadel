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

This step has five parts: create the user and set its password (1a), give it
an organisation and the `architect` group through an admin step (1b), check the
result (1c), create the two rows the harness only reads, its project and its
agent's registry record, and get the record approved (1d), and set the fixture
organisation's promotion policy once (1e). Parts 1b, 1d and 1e are required.
Without an organisation the harness stops at its first AppSync call with
`Organisation could not be determined for this account` (2026-12-09 run).
Without the organisation's name reservation (1b), the project, an `APPROVED`
record or the policy it stops in `arrange()` before it writes anything, naming
what is missing (see 1b, 1d and 1e). The
2026-12-09 run stopped at `createProject` (`project:create permission
required`); the cut would have stopped next at the unapproved record. The
2026-12-11 run stopped at `promoteEnvironmentReleasePointer` with
`NO_BASELINE` and `NO_BASELINE_BOOTSTRAP_DISABLED` (see 1e).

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

#### 1b. Give the user an organisation and the architect group (admin step)

The harness's steps need permissions that the `architect` group holds. The
backend checks them in `backend/src/utils/auth.ts` (`hasPermission`) against the
token's `cognito:groups` claim only; the `admin` group holds all of them.

| Harness step (file)                                                                             | Permission        | Groups that hold it  |
| ----------------------------------------------------------------------------------------------- | ----------------- | -------------------- |
| `createExecutionSpecification`, `submitExecutionSpecification`, `approveExecutionSpecification` | `spec:approve`    | `architect`, `admin` |
| `createEvalSuite`, `addEvalCase`                                                                | `eval:author`     | `architect`, `admin` |
| `freezeEvalSuite`                                                                               | `eval:approve`    | `architect`, `admin` |
| `cutAgentRelease` (`run-smoke.ts`)                                                              | `release:cut`     | `architect`, `admin` |
| `promoteEnvironmentReleasePointer` (`run-smoke.ts`)                                             | `release:promote` | `architect`, `admin` |

The list and read calls (`listProjects`, `listAgentConfigs`, `getEvalRun`, the
pointer read) need only an organisation claim. The seeded `EvalRun` is written
with the caller's AWS credentials, not a Cognito role. The harness does not call
`createProject` or `createAgentConfig`, so it needs neither `project:create`
(`project_manager`, `admin`) nor any registry approval right: the fixture user
stays in `architect` alone, and a smoke user should not have `admin`. `env.ts`
checks the groups after sign-in and, before any AppSync call, stops with
`Missing role: architect` when the token lacks them.

The organisation is a `UserOrgMembership` row. The pre-token-generation trigger
(`backend/src/lambda/pre-token-generation.ts`) mints the token's
`custom:organization` claim only from that row. One admin call gives the user
both the row and the group, the `assignUserRole` mutation (see
[`docs/TENANCY.md`](../../../docs/TENANCY.md), "Operator step: give the
platform admin a membership", route 2). It writes the membership row, puts the
user in the `architect` group (and out of any other group), writes the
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

The harness checks this before its first AppSync call (CIT-805). It reads the
name reservation `NAME#SMOKE-RELEASE-FIXTURE-ORG` from `ORGANIZATIONS_TABLE`
with your AWS credentials (one consistent `GetItem`; step 2 and 3) and stops with
`Prerequisite missing` and nothing written, naming `createOrganization`, when
there is none. A tombstoned name is refused too (the organisation was deleted,
and its name cannot be reused, so the fixture would need another name). It never
creates an organisation and never reads a membership. A failed read (for example
`AccessDeniedException`) also stops the run before any write, and the message
names the error class and the table variable, not the SDK's text, which can hold
your ARN.

The harness signs in fresh on every run, so no further sign-in step is needed
after this call.

#### 1c. Check the result (read-only)

```bash
aws cognito-idp admin-list-groups-for-user \
  --user-pool-id "$USER_POOL_ID" --username "$SMOKE_FIXTURE_USERNAME" \
  --query "Groups[].GroupName"
# expect "architect"

SUB="$(aws cognito-idp admin-get-user --user-pool-id "$USER_POOL_ID" \
  --username "$SMOKE_FIXTURE_USERNAME" \
  --query "UserAttributes[?Name=='sub'].Value | [0]" --output text)"
aws dynamodb get-item --table-name citadel-user-org-membership-dev \
  --key "{\"sub\": {\"S\": \"$SUB\"}}" --query "Item.orgName.S"
# expect "SMOKE-RELEASE-FIXTURE-ORG"
```

The harness also checks this itself: after it signs in, it refuses an ID token
that has no `custom:organization` claim, or whose groups do not cover the table
in 1b (the architect group does), and exits with a message pointing back here, before any AppSync call. It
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

#### 1d. Create the fixture project and agent record once, and get the record approved (admin steps, once per environment)

The harness only **reads** these two rows. It never calls `createProject` or
`createAgentConfig`, and it never approves a record, so it needs no standing
privilege beyond `architect` and cannot write a tenant's project or registry
data. If a row is missing, or the record is not `APPROVED`, `arrange()` stops
before it writes anything, names the row, and points here (CIT-728). Do all
three steps below once; re-runs find the rows by name and reuse them.

Both rows must exist in `SMOKE-RELEASE-FIXTURE-ORG`: `listProjects` and
`listAgentConfigs` return only the signed-in user's organisation, and
`cutAgentRelease` takes the execution specification's organisation from the
project owner's membership row.

**Why the harness stopped here (2026-12-09 runs).** `createProject` needs
`project:create`, which `architect` lacks. `cutAgentRelease` needs an `APPROVED`
registry record, and the dev registry had no auto-approval on 2026-12-09
(`AutoApproval=false` in the deployed template), so `createAgentConfig` leaves the record in
`PENDING_APPROVAL` until an admin decides it
([`docs/AGENT_RECORDS.md`](../../../docs/AGENT_RECORDS.md), "Approvals"). The
decision is admin-only and `decidedBy` comes from the caller's own token.

**(i) Create the project.** The caller must be a user of
`SMOKE-RELEASE-FIXTURE-ORG` who holds `project_manager` or `admin`. The
simplest route is a temporary group on the fixture user:

```bash
aws cognito-idp admin-add-user-to-group \
  --user-pool-id "$USER_POOL_ID" --username "$SMOKE_FIXTURE_USERNAME" \
  --group-name project_manager
```

Sign in as the fixture user afresh (the token carries the groups it had at
sign-in) and send the mutation, in the dev console or against the dev AppSync
API with that ID token:

```graphql
mutation {
  createProject(
    input: {
      name: "SMOKE-RELEASE-FIXTURE-PROJECT"
      description: "Throwaway project owned by the release-path smoke fixture harness. Never used by any shipped seed data."
    }
  ) {
    id
    name
    owner
  }
}
```

Then **remove the group again**; the harness does not need it:

```bash
aws cognito-idp admin-remove-user-from-group \
  --user-pool-id "$USER_POOL_ID" --username "$SMOKE_FIXTURE_USERNAME" \
  --group-name project_manager
```

(`assignUserRole` also drops it, as it keeps one group per user.) One check
first: when the SSM parameter `/citadel/authz/live-membership/<env>` is
`strict`, the write gate on `createProject` judges the membership row's role,
which is `architect`, instead of the token's groups, so the temporary group
does not pass it. Then the project must be created by another user whose
membership row is in `SMOKE-RELEASE-FIXTURE-ORG` and whose row role is
`project_manager` or `admin`; if no such user exists, ask the owner to move
live-membership to `shadow` for that one call. A project created in another
organisation is invisible to `listProjects` and cannot be used: the cut would
refuse it too.

**(ii) Create the agent's registry record.** `createAgentConfig` needs only an
organisation claim, so the fixture user (architect) sends it. Use exactly this
input: the record's content feeds the release's content hash (README.md, "Why
exactly one `AgentRelease` row can ever exist"), and the `name` in it is how the
harness finds the record.

```graphql
mutation {
  createAgentConfig(
    input: {
      agentId: "smoke-release-fixture-agent"
      config: "{\"name\":\"smoke-release-fixture-agent\",\"marker\":\"SMOKE-RELEASE-FIXTURE-AGENT-CONFIG\"}"
      state: active
      categories: ["smoke-release-fixture"]
    }
  ) {
    agentId
    orgId
    state
  }
}
```

The `agentId` in the answer is the registry-assigned record id (the input value
is only a hint); the harness reads it back by name and uses it as the
`agentTargetId`. Run the mutation once, and check with `listAgentConfigs` first
that no record of that name exists.

**(iii) Approve the record (platform admin).** The record is `PENDING_APPROVAL`
unless the registry was deployed with `registryAutoApproval=true`. A platform
admin approves `smoke-release-fixture-agent` on the console's `/approvals` page.
Check it read-only: `listAgentConfigs` answers `registryStatus: "APPROVED"` for
the record, which is exactly what `arrange()` tests.

The one-time cost, then, is: the 1b admin call, the project mutation with its
temporary group, the record mutation, one admin approval, and the 1e policy
call. After that every run needs only the `architect` group.

#### 1e. Set the fixture organisation's promotion policy once (admin or org-admin step, once per environment)

**Why.** The fixture agent has no current pointer in DEV, so its first
promotion has no baseline. Under the default policy the release quality gate
refuses that with `NO_BASELINE` and `NO_BASELINE_BOOTSTRAP_DISABLED`
(`allowNoBaselineOnAbsoluteFloors` is `false` by default,
`backend/src/lambda/utils/release-gate.ts`; the 2026-12-11 run stopped there).
The documented first-release path is to set that field to `true`
([`docs/RELEASE_RUNBOOK.md`](../../../docs/RELEASE_RUNBOOK.md), section 12). It
is a field of the organisation's `PromotionPolicyConfig` row, written by
`setPromotionPolicy`, and that mutation needs `admin` or `org-admin`. The fixture
user is an `architect` and keeps that role, so the harness does not write the
policy. It only reads it: after the registry-record checks and before its first
write, `arrange()` reads the one row of `SMOKE-RELEASE-FIXTURE-ORG` from
`PROMOTION_POLICY_CONFIG_TABLE` with your AWS credentials (a `GetItem`; step 3)
and stops with `Prerequisite missing ... step 1e` and nothing written unless
`allowNoBaselineOnAbsoluteFloors` resolves to `true` for `DEV`. The harness
reads the field the way the gate does: the organisation-wide `policy`, then
`perAgentPolicyOverrides[<agentTargetId>]`, then
`perEnvironmentPolicyOverrides.DEV`, the last one that sets it winning. It also
refuses a row the gate cannot read, as the gate does: when ANY policy field of
the organisation-wide `policy`, of any `perAgentPolicyOverrides` entry or of any
`perEnvironmentPolicyOverrides` entry has the wrong type (a number field holding
a string, `requiredGateClasses` holding anything but strings, a boolean holding
anything but `true` or `false`), the gate refuses every promotion of the
organisation, so the harness stops with `unreadable` and nothing written. A
number that is merely out of range stays readable, because the gate drops such a
field and keeps the row.

**The call.** The row is keyed by the organisation, `setPromotionPolicy` replaces
the whole row, and a row can only be written for the caller's own organisation.
First read it (same caller, same organisation), which should answer `null`:

```graphql
query {
  getPromotionPolicy(orgId: "SMOKE-RELEASE-FIXTURE-ORG") {
    orgId
    policy
    perAgentPolicyOverrides
    perEnvironmentPolicyOverrides
  }
}
```

If a row exists, carry its other fields into the call below. Then write the
override for `DEV` only:

```graphql
mutation {
  setPromotionPolicy(
    orgId: "SMOKE-RELEASE-FIXTURE-ORG"
    input: {
      perEnvironmentPolicyOverrides: "{\"DEV\":{\"allowNoBaselineOnAbsoluteFloors\":true}}"
    }
  ) {
    orgId
    perEnvironmentPolicyOverrides
    updatedBy
  }
}
```

`perEnvironmentPolicyOverrides` is an `AWSJSON` field: the argument is the JSON
text `{"DEV":{"allowNoBaselineOnAbsoluteFloors":true}}` as a GraphQL string. Only
the fixture organisation's row is written, and only its DEV layer: STAGING and
PROD keep the default, and the write-time ladder check passes (prod may be no
looser than staging, and DEV has no predecessor). Other organisations are not
touched. To undo it, call the mutation again carrying the row's other fields
(`policy`, `perAgentPolicyOverrides`) and `"{}"` for
`perEnvironmentPolicyOverrides`: the mutation replaces the whole row.

**Who may call it.** A user in the Cognito group `admin` or `org-admin` whose
token carries `custom:organization` = `SMOKE-RELEASE-FIXTURE-ORG`, which comes
from a `UserOrgMembership` row. The resolver compares `orgId` with the token's
organisation before anything else and has no platform-admin exemption, so these
callers are refused: the fixture user (`UnauthorizedError: admin role required to
modify promotion policy configuration`), and an `admin` or `org-admin` whose
membership is another organisation (`AccessDeniedError: orgId does not match
your organization`). A user holds one group, so the fixture user cannot take
`org-admin` and stay an `architect`. Use another user that you own, not the
fixture user, and have a platform admin give it the group and the membership
with the call from 1b and the role `org-admin`:

```graphql
mutation {
  assignUserRole(
    input: {
      userId: "<the operator's own e-mail address>"
      role: "org-admin"
      organization: "SMOKE-RELEASE-FIXTURE-ORG"
    }
  ) {
    success
    message
  }
}
```

That user signs in afresh (the claims are read from the token) and sends the
two operations above. The test
`backend/test/release-smoke-harness-record-id.test.ts` sends this exact
mutation input to the real `setPromotionPolicy` handler, as each of these callers.

**What the run needs besides the policy, and what the harness now does.**

- The gate also checks the absolute floors. The harness's seeded `EvalRun`
  carries `scoreAggregates` (five passed `task_success` cases, synthetic: the
  fixture proves the cut, the promotion and the dispatch read, not the scoring
  pipeline), which clears the default floors (`taskSuccessMin` 0.9,
  `minSampleCount` 5). A policy that raises a floor above that (for example
  `minSampleCount: 10`) makes the gate refuse the run again with
  `THRESHOLD_FAILED`; the harness does not check the floors. The run id is
  derived with the key `...-IDEMPOTENCY-KEY-SCORED`: the run an earlier harness
  seeded without scores sits under another id, is never read and is not
  updated.
- Under `strict` governance mode (the environment's
  `/citadel/governance/enforce/dev`) a promotion also needs
  `approval: { approved: true }`. The harness sends it, with a justification
  that names the smoke harness, on its one promotion, for its own fixture
  agent into DEV only. The quality gate runs first and is not changed; in
  shadow and permissive mode the approval is only recorded.

**A run promotes once (decision D5 B, 2026-12-14).** The harness promotes only
when the fixture agent has no DEV pointer. The first run moves the pointer to
version 1. A later run finds the pointer, checks that it belongs to the fixture
organisation and agent and names the release the run cut, prints `did not
promote` and moves nothing; a pointer that names another release stops the run
with a message that says so. The harness never sends a second promotion,
because a second promotion has a baseline. The gate then compares the
candidate's run with the baseline release's run case by case, and the seeded run
has no case results, so the real gate refuses with `NOTHING_TO_COMPARE`: no case
is present in both runs (`hasGenuineEvidence` in `eval-comparison.ts`). The
comparison's minimum sample of 10 (`DEFAULT_COMPARISON_THRESHOLDS`) is a
separate, per-dimension rule and is not the cause. A test in
`backend/test/release-smoke-harness-record-id.test.ts` pins that refusal with
the real gate. What the smoke no longer proves is listed in README.md, "What a
run proves", and in "What this does NOT cover" below.

### 2. Discover the remaining configuration values

From your dev deployment's CloudFormation outputs (read-only calls, no
writes):

```bash
aws cloudformation describe-stacks --stack-name citadel-backend-dev \
  --query "Stacks[0].Outputs"
# -> GraphQLApiUrl, UserPoolId, UserPoolClientId
```

The five tables are all in `citadel-backend-dev`, and their names are fixed
(`tableName` in `backend/lib/backend-stack.ts`), with no generated hash suffix:

| Variable                             | Table name                                   |
| ------------------------------------ | -------------------------------------------- |
| `EVAL_RUNS_TABLE`                    | `citadel-eval-runs-<env>`                    |
| `ENVIRONMENT_RELEASE_POINTERS_TABLE` | `citadel-environment-release-pointers-<env>` |
| `AGENT_RELEASES_TABLE`               | `citadel-agent-releases-<env>`               |
| `PROMOTION_POLICY_CONFIG_TABLE`      | `citadel-promotion-policy-config-<env>`      |
| `ORGANIZATIONS_TABLE`                | `citadel-organisations-<env>`                |

Do not look the names up with `describe-stack-resources`: in the 2026-12-08 dev
run it did not return the EvalRuns or pointers table as an
`AWS::DynamoDB::Table` resource. To confirm a table exists, use
`aws dynamodb describe-table --table-name <name>` (read-only).

`citadel-governance-dev` holds only `citadel-environment-release-pointer-history-<env>`,
which this harness does not use. The environment release pointers table is not
in the governance stack. `assert_dispatch_resolves.py` needs the pointers and
agent releases table names, and `run-smoke.ts` needs the eval runs, pointers and
promotion policy table names. The harness only reads the promotion policy table
(`GetItem`, the preflight of step 1e) and the organisations table (`GetItem`,
the preflight of step 1b), so the profile in `AWS_PROFILE` needs
`dynamodb:GetItem` on both besides what it already needs for the eval runs table.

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
export PROMOTION_POLICY_CONFIG_TABLE='citadel-promotion-policy-config-dev'
export ORGANIZATIONS_TABLE='citadel-organisations-dev'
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

# Arrange + cut + promote (reads the organisation from 1b, the project and the
# agent record from 1d and the promotion policy from 1e, writes the other fixture rows + one release +
# one pointer move to your DEV deployment, on the first run only):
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
converges to the same single release row. The pointer row is written once:
the first run moves it to version 1, and a later run prints `did not promote`
and leaves it alone (step 1e).

## What this does NOT cover (by design)

- It never creates the organisation (setup step 1b): it only reads its name
  reservation, and stops before its first AppSync call when there is none.
- It never writes the promotion policy (setup step 1e): it only reads it, and
  stops before any write when the policy would make the gate refuse the first
  release.
- It never creates its project or its agent record, and never approves the
  record (setup step 1d). So it does not smoke `createProject` or
  `createAgentConfig`: the spec, eval, cut and promotion paths and the dispatch
  read run through the real resolvers, and those two are not exercised.
- It never runs the real eval-runner/judge pipeline — the `COMPLETED`
  `EvalRun` is seeded directly (see `fixtures.ts`'s module doc for why).
- It sends `approval: { approved: true }` for its own fixture promotion into
  DEV, because strict mode asks for it. It decides no other approval.
- It promotes once and never moves a pointer that exists, so it does not
  exercise a promotion with a baseline (the gate's comparison path), nor repeat
  convergence (a second promotion raising the version of one pointer row). The
  baseline path is covered by the gate's unit tests, not by the smoke.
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
