# Deployed Smoke Test

Headless post-deploy smoke that validates the critical AppSync paths against a live Citadel deployment: authentication, subscriptions, conversation round-trips, tool invocation, workflow execution, and the blueprint catalog.

## Prerequisites

- Node.js 26+
- A deployed Citadel environment with a Cognito user pool client that has `ALLOW_ADMIN_USER_PASSWORD_AUTH` enabled
- A Cognito user with access to the target project. Use a dedicated smoke
  user that can reach only the smoke project (no customer data): the smoke
  signs in with its password on every deploy.
- The Echo Demo workflow and the smoke echo tool seeded in the deployment.
  The tool is seeded in every environment, `prod` included, under the
  constant id `smoke-echo-tool` (set `SMOKE_TOOL_ID=smoke-echo-tool`)

## Environment variables

Run `--print-env-template` to get a ready-to-fill template:

```bash
node backend/scripts/smoke/deployed-smoke.mjs --print-env-template > .env.smoke
```

Fill in the values, then source them:

```bash
set -a; source .env.smoke; set +a
```

## Running

From the repository root:

```bash
npm run smoke --prefix backend
```

Or directly:

```bash
node backend/scripts/smoke/deployed-smoke.mjs
```

## Running from deploy.sh

`./deploy.sh` runs this smoke after an `--all` or `--backend-only` deploy
(skip it with `--no-verify`). It reads `USER_POOL_ID`, `CLIENT_ID` and
`APPSYNC_URL` from the `citadel-backend-<env>` stack outputs and maps the
fixtures from its own environment:

| deploy.sh reads | Smoke variable |
|-----------------|----------------|
| `SMOKE_USERNAME`, `SMOKE_PASSWORD` | same names |
| `SMOKE_PROJECT_ID` | `PROJECT_ID` |
| `SMOKE_ECHO_WORKFLOW_ID` | `ECHO_WORKFLOW_ID` |
| `SMOKE_TOOL_ID` (optional, default `smoke-echo-tool`) | same name |

A failing check fails the deploy run (exit 1), and the report is kept in
`deployment-smoke-report.json` at the repo root. In `dev` and `test` the smoke is
skipped with a warning when a fixture variable is unset; elsewhere the run
fails. The smoke echo tool is seeded in every environment. Details:
`docs/DEPLOYMENT.md`, section "Post-deploy smoke".

### Smoke fixture approval (once per environment)

The seeder submits the `smoke-echo-tool` registry record for approval. When
the registry has auto-approval (`-c registryAutoApproval=true`) it lands
`APPROVED` and nothing more is needed. Otherwise it stays `PENDING_APPROVAL`
(the seeder logs `ACTION REQUIRED: ... An admin must approve smoke-echo-tool
once per environment`) and the `test-tool` check fails until an admin
approves it on the `/approvals` page. The seeder never approves its own
record.

The seeder adopts or updates only a record that carries its marker
(`citadelFixture=smoke-echo-tool` in the record metadata). A same-named
record without the marker is logged and left untouched; rename or delete it
to let the seeder manage `smoke-echo-tool`. A record created by an earlier
non-prod seeder (before the marker existed) is treated the same way and is
left as it is, which keeps it working.

## What each step proves

| # | Check | What it proves |
|---|-------|----------------|
| 1 | `auth` | Cognito admin-initiate-auth returns a valid ID token (user pool client configured, user exists, password correct). |
| 2 | `subscription-negative` | Subscribing to `onConversationMessage` with a zero-UUID project, to `onWorkflowProgress` with a zero-UUID execution and to `onAppStatusChange` with a zero-UUID app triggers a refusal or completes without data for each. Validates the project and backend subscription authorizer Lambdas. A `start_ack` on any of them fails the check and names the field: that gate's denial was lost. |
| 3 | `chat-roundtrip` | `sendMessage` + `onConversationMessage` subscription: a TURN_ACCEPTED arrives within 8 s and an agent response within 90 s — proves the intake agent, EventBridge routing, and the AppSync publish pipeline are operational. |
| 4 | `test-tool` | `testTool` mutation succeeds — validates the governed worker tool-run path (the `lambda`-binding smoke echo fixture). |
| 5 | `workflow-execution` | `startExecution` of the Echo Demo workflow + `onWorkflowProgress` reaches a terminal COMPLETED status with all nodes done — proves the StepRunner, node dispatch, and progress subscriptions work end to end. |
| 6 | `list-blueprints` | `listBlueprints` returns a non-empty list containing the Echo Demo — validates the blueprint catalog and the seeded data. |

## Output

A JSON report is written to stdout:

```json
{
  "timestamp": "2026-11-05T12:00:00.000Z",
  "checks": [
    { "name": "auth", "pass": true, "durationMs": 342 },
    { "name": "subscription-negative", "pass": true, "durationMs": 1204 }
  ],
  "summary": { "total": 6, "passed": 6, "failed": 0 }
}
```

Exit code `0` when all checks pass, `1` when any check fails.
