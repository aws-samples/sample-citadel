# Citadel - Deployment Guide

Complete guide for deploying the Citadel application with AgentCore integration support.

## Quick Start

```bash
# 1. Configure environment
cp backend/.env.example backend/.env
# Edit backend/.env with your AWS account and admin credentials

# 2. Deploy everything
export AWS_PROFILE="your-aws-profile"
./deploy.sh --profile your-aws-profile
```

That's it! The Gateway ID is automatically configured from the Services Stack.

## Prerequisites

- **Node.js** 26+ installed
- **Python** 3.15 installed
- **AWS CLI** configured with credentials
- **AWS CDK** CLI installed: `npm install -g aws-cdk`
- **Container runtime** — Docker or Finch (for Lambda bundling, see below)
- **Bash** 3.2 or later — `deploy.sh` runs on the macOS default bash 3.2 as well as newer versions. CI runs the `deploy_all_stacks` stack-orchestration path and a few helpers under bash 3.2 (`scripts/test-deploy-sh-bash32.sh`); the rest of the script is not run there.
- **AWS Account** with appropriate permissions

### Python Dev Environment Setup

The Python version used across CI, the intake service's Docker image, and the CodeBuild buildspecs is pinned once in `.python-version` at the repo root. To set up a matching local virtualenv for running the arbiter and service Python test suites (`pytest arbiter/`, `pytest service/`):

```bash
./scripts/dev-python-setup.sh
```

The script creates (or reuses) `.venv/` at the repo root targeting the `.python-version` version, preferring `uv venv` if `uv` is installed and falling back to `python3.15 -m venv` otherwise, then installs `arbiter/requirements-ci.txt` and the intake service's `requirements.txt` + `requirements-dev.txt` — the same dependency sets `ci.yml` installs for the Arbiter and Service test jobs. It is idempotent: re-running it reuses the existing virtualenv and reinstalls the pinned requirement sets in place. After it finishes, activate the virtualenv with `source .venv/bin/activate` and run `pytest arbiter/ -v --tb=short` or `pytest service/ -v --tb=short`.

Note: while Python 3.15 is still pre-release, a standalone interpreter build downloaded on demand by `uv venv --python 3.15` may be an early alpha whose C ABI has not yet stabilized, which can cause compiled dependencies (e.g. `pydantic-core`) to fail to import with an `undefined symbol` error even though a `cp315`-tagged wheel exists on PyPI. This is independent of the intake Docker image, which uses the official `python:3.15-slim-bookworm` base and is verified separately via the image build probe in CI.

### Container Runtime (Finch instead of Docker Desktop)

Docker Desktop requires a commercial license for organisations with 250+ employees or $10M+ revenue. [Finch](https://github.com/runfinch/finch) is an open source alternative that works with AWS CDK.

Install Finch via Homebrew:

```bash
brew install --cask finch
```

Initialise and start the VM (first time only):

```bash
finch vm init
finch vm start
```

Tell CDK to use Finch instead of Docker by setting the `CDK_DOCKER` environment variable:

```bash
export CDK_DOCKER=finch
```

Add this to your shell profile (`~/.zshrc` or `~/.bashrc`) to make it permanent:

```bash
echo 'export CDK_DOCKER=finch' >> ~/.zshrc
```

All CDK commands (`cdk synth`, `cdk deploy`, etc.) will then use Finch for container operations.

### Local arm64 Bundling (x86 Linux Hosts)

arm64 is the single build platform for every Citadel image and for the runner-sensitive CI jobs: container images are built with `--platform linux/arm64`, and the CI jobs that build or bundle them run natively on `ubuntu-24.04-arm` runners rather than under QEMU. Pin multi-platform base images by their image index digest, never by a single-platform child manifest digest.

Every Lambda function and layer in Citadel targets arm64 (see `LAMBDA_ARCHITECTURE` in `backend/lib/runtime-constants.ts`). On Apple Silicon Macs this is native and requires no extra setup. On an **x86-64 Linux** host, Docker (or Finch) needs QEMU user-mode emulation registered so it can build arm64 container images.

Register the emulator (not persistent across reboots on most distros):

```bash
docker run --privileged --rm tonistiigi/binfmt --install arm64
```

Verify it is active:

```bash
ls /proc/sys/fs/binfmt_misc | grep qemu-aarch64
```

If the emulator is **not** registered you will see `exec /bin/sh: exec format error` during `cdk synth` or any bundling command (`npm run split:gates`, etc.).

> **Note:** Unit tests never require Docker — the `CITADEL_SKIP_BUNDLING` default in the Jest configuration stubs out all CDK bundling at test time.

## Configuration

### 1. Environment Variables

Create and configure the environment file:

```bash
cp backend/.env.example backend/.env
```

Edit `backend/.env`:

```bash
# Required
ENVIRONMENT=dev
CDK_DEFAULT_ACCOUNT=123456789012  # Your AWS account ID
CDK_DEFAULT_REGION=ap-southeast-2  # Your preferred region

# Admin User (required for first deployment)
ADMIN_EMAIL=admin@example.com
ADMIN_FIRST_NAME=Admin
ADMIN_LAST_NAME=User

# Alarm delivery (required for prod-like environments, see "Governance defaults per environment" below; optional for dev/test)
ALARM_DELIVERY=email              # one of: email | slack | none
ALARM_EMAIL=oncall@example.com    # required when ALARM_DELIVERY=email
# ALARM_SLACK_WORKSPACE_ID=T0XXXXXXX  # required when ALARM_DELIVERY=slack
# ALARM_SLACK_CHANNEL_ID=C0XXXXXXX    # required when ALARM_DELIVERY=slack
# ALARM_DELIVERY_NONE_ACK_UNTIL=2027-03-01T00:00:00Z  # lets a prod-like env use ALARM_DELIVERY=none until this date

# Trace backend for the waterfall trace viewer (optional; default: xray). The IAM grant follows it.
# TRACE_BACKEND=xray                # one of: xray | spans

# Legacy grace periods (optional; unset = refused). ISO dates, e.g. 2027-03-01T00:00:00Z
# EXTERNAL_ID_LEGACY_CUTOFF=        # stored tenant-chosen external ids
# IMPORT_INVOKE_LEGACY_CUTOFF=      # imported agents with no vended credentials or platform-target approval
```

**Note:** The admin password is auto-generated by AWS Secrets Manager during deployment. You do not need to set it manually. See [Post-Deployment](#post-deployment) for how to retrieve it.

**Note:** `ALARM_DELIVERY` selects who is subscribed to the platform SNS alarm topics — without it the CloudWatch alarms fire into topics with no subscriber. Leaving it unset is treated as `none` for dev/test, but is a **hard synth failure for prod-like environments** (see the classifier note under *Governance defaults per environment*). `none` is refused there too, because alarms would reach no human, unless `ALARM_DELIVERY_NONE_ACK_UNTIL` is set to a future ISO date; synth fails again once that date passes. An invalid value always fails synth. `email` mode requires `ALARM_EMAIL` and the recipient must click the SNS confirmation link once before delivery works; `slack` mode requires both Slack IDs plus a one-time AWS Chatbot workspace OAuth authorization in the console that CDK cannot perform. See the alarm-delivery block in `backend/.env.example` for the full explanation, and [docs/OBSERVABILITY.md](OBSERVABILITY.md) for how to verify delivery.

**Governance defaults per environment.** A production-like environment is governed from its first deploy; dev and test are not. Which environment names count as production-like is decided in one place, `backend/lib/environment-class.ts` ([ADR 0002](adr/0002-shared-environment-classifier.md)): `staging`, `stage`, `preprod`, `pre-prod`, `prod`, `production` and `prd`, alone or followed by `-`, `_`, `.` or a digit, case-insensitively. A name that only starts like one of them (`product-demo`) fails the synth; set `ENVIRONMENT_CLASS=production` or `ENVIRONMENT_CLASS=development` to say which it is. The same classifier picks the alarm-delivery rule and the alarm threshold set.

| Setting | dev, test and other names | staging, prod |
| --- | --- | --- |
| `/citadel/governance/enforce/<env>` seed | `permissive` | `shadow` |
| `APPROVAL_GATE_ENABLED` | `false` | `true` |

`shadow` records would-block evidence and blocks nothing; the operator moves to `strict` after the soak with the `setGovernanceMode` mutation, following the go-live checklist in [GOVERNANCE_ROLLOUT_RUNBOOK.md](GOVERNANCE_ROLLOUT_RUNBOOK.md#go-live-checklist-for-a-production-like-environment). Go-live covers four mode parameters: `/citadel/governance/enforce/<env>` and `/citadel/authz/live-membership/<env>`, each seeded `shadow`, `/citadel/authz/role-gate/<env>`, seeded `strict` when the environment name starts with `prod` and `shadow` otherwise (CIT-657 PR 4), and `/citadel/governance/release-gate/<env>` (CIT-734), which stages the release-aware dispatch gate on its own. A new production environment therefore starts with the role gate `strict`: the project, workflow, tool and data store write gates and the platform-admin write confinement enforce from the first deploy, and the seeded admin can write from the first deploy because the seed function gives it a membership row (an admin seeded before CIT-857 needs `assignUserRole` first, [TENANCY.md](TENANCY.md)). The release gate parameter is a create-only seed in the governance stack: `strict` when the environment name starts with `prod`, `shadow` otherwise. After deploying to a non-production environment, the release gate records `ReleaseDispatchWouldBlock` and refuses nothing until an operator runs `aws ssm put-parameter --name /citadel/governance/release-gate/<env> --value strict --overwrite` (see [RELEASE_RUNBOOK.md](RELEASE_RUNBOOK.md#release-gate-mode)); production refuses an agent that has no release pointer from its first deploy, so cut and promote releases before deploying production. The [four-row table](GOVERNANCE_ROLLOUT_RUNBOOK.md#go-live-mode-parameters) gives the flip command, the soak evidence and the alarm for each. After an `all` or `backend` deploy of a production-like environment, `deploy.sh` reads the four parameters and prints one warning for each that is still `shadow` or `permissive` (read-only; it never writes a parameter and never fails the deploy). `GOVERNANCE_SEED_MODE` overrides the seed. On a production-like environment synth refuses `strict` (production reaches it through `shadow`) and refuses `permissive` unless `GOVERNANCE_PERMISSIVE_ACK_UNTIL` holds a future ISO date; a past or malformed date fails synth. `APPROVAL_GATE_ENABLED=false` is still accepted there and prints a synth warning. The seed applies to a new environment only: the parameter is a create-only seed (CIT-558), so a redeploy never rewrites an operator's value. The first deploy after that change deletes the old CloudFormation-managed copy of `/citadel/governance/enforce/<env>`, `/citadel/governance/effective_at/<env>` and `/citadel/authz/live-membership/<env>`; record their values first and restore them as `deploy.sh` prints (see [RUNBOOKS.md, Mode parameters after a deploy](RUNBOOKS.md#mode-parameters-after-deploy)).

A fifth mode parameter, `/citadel/governance/separation-of-duties/<env>` (CIT-697), stages the rule that the requester of an execution specification, and the author of a release promoted under strict governance, may not approve it. It is seeded `strict` when the environment name starts with `prod` and `shadow` otherwise, and it is not part of the go-live check that `deploy.sh` prints. See [APPROVAL_GATING.md](APPROVAL_GATING.md#separation-of-duties-for-execution-specifications-and-strict-release-promotions-cit-697).

**Note:** Records that still use a stored, tenant-chosen external id, and imported AgentCore runtime, Lambda or Bedrock agent records with no vended credentials and no platform-target approval, are **refused by default**. `EXTERNAL_ID_LEGACY_CUTOFF` and `IMPORT_INVOKE_LEGACY_CUTOFF` opt into a grace period that ends at the ISO date; `deploy.sh` passes each to the synth (`-c externalIdLegacyCutoff`, `-c importInvokeLegacyCutoff`) only when it is set, and fails the deploy on a value that is not an ISO date. See [docs/AGENT_IMPORT.md](AGENT_IMPORT.md#organisation-external-id) and [docs/DATASTORES_INTEGRATIONS.md](DATASTORES_INTEGRATIONS.md).

**Note:** `TRACE_BACKEND` is a supported adopter choice for how the waterfall trace viewer reads trace data — `xray` (the default) reads from AWS X-Ray directly and works out of the box with no prerequisites; `spans` reads spans from CloudWatch Logs via Transaction Search. Selecting `spans` requires CloudWatch Transaction Search to be enabled in the target account/region first — without it, the viewer returns **empty results, not an error** (a silent-blindness failure mode). See [docs/TRACING_RUNBOOK.md](TRACING_RUNBOOK.md) for the cutover procedure before switching an environment from `xray` to `spans`.

### 2. AWS Profile

Set your AWS profile:

```bash
export AWS_PROFILE="your-profile-name"
```

Or use the `--profile` flag with deployment commands.

## Before you deploy

Run these read-only checks first. Each exits non-zero when it finds something to resolve.

- **Integration rows with a removed type.** The GraphQL `IntegrationType` enum no longer lists `SHAREPOINT`, `SALESFORCE` or `GITHUB` (they never had a connector). A stored row of one of those types cannot be returned once the schema is deployed. Run `cd backend && npm run integrations:scan-types -- --env <env> --region <region>` and resolve every `[FINDING]` before deploying. See [Pre-deploy check](INTEGRATION_SETUP.md#pre-deploy-check-rows-with-a-removed-type).

## Deployment Steps

### Step 1: First Deployment

Deploy all stacks:

```bash
export AWS_PROFILE="your-profile-name"
./deploy.sh --profile your-profile-name
```

**What gets deployed** (in dependency order):
- ✅ Backend Stack: AppSync API, Cognito, DynamoDB, Lambda functions
- ✅ Projects Stack: Projects/conversations domain resolvers (split from backend)
- ✅ Registry Stack: Agent registry and agent-import domain resolvers (split from backend)
- ✅ Services Stack: Bedrock agents, AgentCore Gateway, Knowledge Base
- ✅ Gateway Stack: AgentCore Gateway configuration
- ✅ Governance Stack: Governance resolvers, KMS, and governance surfaces
- ✅ Arbiter Stack: Agent orchestration system
- ✅ Telemetry Stack: Invocation cost ledger plus cost/trace/replay APIs
- ✅ Edge Stack: CloudFront WAF web ACL (always in us-east-1; see [Edge stack](#edge-stack-cloudfront-waf))
- ✅ Frontend Stack: React app on S3/CloudFront

**Duration:** 15-20 minutes

The Gateway ID is automatically imported from the Services Stack and passed to the Integration Resolver Lambda function. No manual configuration needed!

## Deployment Options

### Full Deployment

```bash
# Deploy all stacks
./deploy.sh --all --profile my-profile
```

### Backend Only

```bash
# Deploy only backend
./deploy.sh --backend-only --profile my-profile
```

### Frontend Only

```bash
# Deploy the frontend and the edge (WAF) stack it reads
./deploy.sh --frontend-only --profile my-profile
```

### Specific Stack

```bash
# Deploy specific stack (use the real stack name: citadel-<stack>-<env>)
./deploy.sh citadel-backend-dev --profile my-profile
```

### Skip Builds

```bash
# Skip frontend build
./deploy.sh --skip-frontend citadel-backend-dev

# Skip backend build
./deploy.sh --skip-backend citadel-frontend-dev
```

## Deployment Script Options

| Option | Description |
|--------|-------------|
| `--all` | Deploy all stacks (default) |
| `--backend-only` | Deploy all non-frontend stacks (backend + projects + registry + services + gateway + governance + arbiter + telemetry); the edge stack travels with the frontend |
| `--frontend-only` | Deploy the frontend stack and the edge stack it reads (edge first) |
| `--skip-frontend` | Skip frontend build |
| `--skip-backend` | Skip backend build |
| `--profile <name>` | Use specific AWS profile |
| `--dry-run` | Preview changes only (`cdk diff`) — nothing is deployed |
| `--no-verify` | Skip post-deploy health checks and the post-deploy smoke (the manifest records `smoke: skipped`) |
| `--expect-ref <ref>` | Abort unless HEAD resolves to `<ref>` (branch name, full or short sha). See Deploy Safety Gates. |
| `--allow-deletions` | Proceed even if `cdk diff` shows resource DELETIONS (default: refuse). Does not lift the mode parameter gate below. |
| `--allow-failed-stack-delete` | Delete a stack that is in `ROLLBACK_COMPLETE` or `DELETE_FAILED` so it can be deployed again (default: refuse). `--allow-deletions` does not lift this refusal. See [Failed stacks](#failed-stacks). |
| `--allow-replacements` | Proceed even if `cdk diff` shows hard resource REPLACEMENTS (default: refuse; Lambda layer and version replacements are not gated). |
| `--allow-unsnapshotted-mode-parameters` | Proceed although the diff deletes a governance or authz mode parameter whose value `deploy.sh` could not read beforehand (default: refuse). See [Mode parameter snapshot](#7-mode-parameter-snapshot). |
| `--allow-unbounded-roles` | Deploy the gateway and arbiter stacks although a minted role lacks its permissions boundary (default: refuse). See [Permissions boundary preflight](#8-permissions-boundary-preflight). |
| `--allow-untracked` | Proceed even if non-ignored untracked files exist (default: refuse). |
| `--allow-dirty` | Proceed even if the working tree is dirty (default: refuse). |
| `--admin-email <addr>` | Admin email for initial user (overrides `ADMIN_EMAIL` env var) |
| `--help` | Show help message |

### Edge stack (CloudFront WAF)

`citadel-edge-<env>` holds the WAFv2 web ACL that protects the frontend CloudFront distribution. AWS only allows a `CLOUDFRONT`-scoped web ACL in **us-east-1**, so this stack deploys there whatever `CDK_DEFAULT_REGION` is; every other stack deploys to your region.

**What the web ACL does**

| Priority | Rule | Action |
|----------|------|--------|
| 10 | `AWSManagedRulesAmazonIpReputationList` | AWS-managed block list of known-bad source IPs |
| 20 | `RateLimitPerIp` | Blocks an IP that sends more than 2000 requests in 5 minutes |
| 30 | `AWSManagedRulesCommonRuleSet` | OWASP-style common exploits |
| 40 | `AWSManagedRulesKnownBadInputsRuleSet` | Requests that exploit known vulnerabilities (for example Log4j) |

Everything else is allowed. Each rule publishes CloudWatch metrics named `citadel-edge-<env>-<rule>` (namespace `AWS/WAFV2`, region `us-east-1`) and samples requests.

**Logs.** Web ACL logs go to the CloudWatch log group `aws-waf-logs-citadel-<env>` in us-east-1 with 90-day retention. The `authorization` and `cookie` headers are redacted. Query them with Logs Insights, for example `filter action = "BLOCK" | stats count() by terminatingRuleId`.

**How the frontend gets the ARN.** The ACL id is generated by WAF, so it cannot be named in advance. `EdgeStack` and `FrontendStack` both set `crossRegionReferences: true`, and CDK passes the ARN through an SSM-backed export that it writes in us-east-1 and reads back in the frontend's region. The edge stack depends on nothing, so the reference cannot form a cycle, and the frontend stack depends on the edge stack. If you deploy the app to us-east-1 itself, the same code produces an ordinary cross-stack export.

**Prerequisites**

- Bootstrap us-east-1 once per account, even if you deploy elsewhere: `cdk bootstrap aws://ACCOUNT-ID/us-east-1 --profile your-profile`. The edge stack and the cross-region export both use CDK assets. `deploy.sh` checks this before any build (see [CDK bootstrap preflight](#9-cdk-bootstrap-preflight)) and prints the exact `npx cdk bootstrap aws://<account>/us-east-1` command when it is missing, instead of failing after the backend stacks have deployed.
- The deploying role needs the WAF logging permissions `logs:CreateLogDelivery`, `logs:PutResourcePolicy` and `logs:DescribeResourcePolicies` in addition to `wafv2:*`. AWS WAF creates the log delivery resource policy itself. CloudWatch Logs allows 10 resource policies per region, so an account near that limit fails the first deploy here.

**Deploy order.** `deploy.sh` deploys the edge stack immediately before the frontend stack (`--all` and `--frontend-only`), skips the frontend when the edge stack fails, and checks the edge stack's status in us-east-1 (not `CDK_DEFAULT_REGION`). `--backend-only` does not touch it. Tear down in the reverse order: delete the frontend stack first. CloudFormation does not stop you deleting the edge stack first, but the distribution would then point at a deleted web ACL and the next frontend update would fail.

**First deploy after upgrading.** The distribution switches its web ACL (from none, or from the old ACL that only existed when you deployed to us-east-1) and its S3 access from an Origin Access Identity to Origin Access Control. CloudFormation updates the distribution first and the bucket policy second, so expect a short window (seconds, plus CloudFront propagation) in which the bucket answers 403 to the CDN. Deploy outside peak hours.

**Tuning the rate limit.** The default of 2000 requests per 5 minutes per IP is a starting point. Raise or lower it with the `rateLimit` prop of `EdgeStack` in `backend/bin/app.ts` (minimum 10). Before tightening it, check the `RateLimitPerIp` metric for blocked traffic; users behind one corporate NAT share an IP.

### Per-app API throttling

AWS WAF cannot be associated with API Gateway HTTP APIs, so the per-app APIs that `publishApp` creates are protected by route-level throttling on their one public route, `POST /invoke`. The publish handler creates the stage with the stage default set to this limit, then sets the limit on the `POST /invoke` route itself once that route exists (API Gateway refuses a stage setting for a route that does not exist yet): **100 requests per second, burst 200**, per app (the stage default carries the same limit, so a route added later is never unthrottled). Before this change the stage allowed 1000 per second with a burst of 5000.

- Change the limits with the `appApiInvokeRateLimit` and `appApiInvokeBurstLimit` props of `GatewayStack` in `backend/bin/app.ts`. Both must be positive integers and the burst must be at least the rate, or synth fails.
- The limit applies to apps published after the change. An app published earlier keeps its existing stage settings until it is unpublished and published again.
- The limit is per app and route, not per caller. It bounds what one app can push into EventBridge and the agent workflow behind it; individual callers are not limited separately, because the authorizer only checks the API key.

## Deploy Safety Gates

Deploys go into a **shared** environment through `./deploy.sh`, run by an
operator or by the deploy pipelines below, so `deploy.sh` runs its safety gates
BEFORE any CDK work. They exist because
of two real incidents:

- **Wrong-ref deploy (provenance).** A run deployed a branch from the wrong
  clone while the intended work sat elsewhere, and later an operator mistook
  stale scrollback for a completed deploy.
- **Divergent-branch deletion.** Deploying a branch that predates another
  *unmerged* branch made CDK reconcile the environment to the deployed tree and
  silently **DELETE** stateful resources the other branch had added (a table, a
  seeded record, an IAM grant, an env var) — all while reporting success.

### 1. Expected-ref gate (`--expect-ref`)

`--expect-ref <ref>` cross-checks the ref you INTENDED against the ref actually
resolved from `HEAD`. It accepts a branch name, a full sha, or a short/prefix
sha, normalises, and **ABORTS on mismatch, printing both**. When `--expect-ref`
is omitted the script prints the resolved branch + short sha and requires an
interactive confirmation; **if stdin is not a TTY (an unattended run) it refuses
rather than hang** — an unattended deploy must never silently proceed without a
named ref.

### 2. Dirty / divergence gates — refuse-vs-warn matrix

| Condition | Behaviour | Why |
|-----------|-----------|-----|
| Working tree **dirty** | **REFUSE** (override: `--allow-dirty` → loud warn, manifest records `git_dirty=dirty`) | A dirty tree corresponds to no commit, so the recorded provenance sha would misrepresent what is running. |
| HEAD **not an ancestor of `origin/main`** AND no `--expect-ref` | **REFUSE** | The divergent-branch shape: an unconfirmed divergent deploy is exactly how stateful resources get silently reconciled away. |
| HEAD not an ancestor of `origin/main` WITH `--expect-ref` | **WARN** (proceed) | Supplying `--expect-ref` is the operator explicitly asserting the divergent ref is intentional; the deletion gate remains the backstop. |
| `--expect-ref` mismatch | **REFUSE** (names both refs) | Wrong clone/branch. |
| No `--expect-ref`, no TTY | **REFUSE** | Unattended run without a named intended ref. |

### 3. Deletion gate — FAIL CLOSED

`deploy.sh` parses its own `cdk diff` for resource **deletions** (lines whose
first token is the CDK removal marker `[-]`) and **REFUSES**, naming each
resource (e.g. `this deploy will DELETE citadel-smoke-idempotency-dev`), unless
you pass `--allow-deletions`. It **fails closed**: if the diff is empty or
`cdk diff` failed, it refuses rather than assume there are no deletions.

<a id="failed-stacks"></a>
#### Failed stacks

CloudFormation cannot update a stack in `ROLLBACK_COMPLETE` (the first create
failed and rolled back) or `DELETE_FAILED`, so the stack has to be deleted
before it can be deployed again. That delete is not a line in `cdk diff`, so
the deletion gate does not see it, and `--allow-deletions` does not cover it.
`deploy.sh` deletes such a stack only when you pass `--allow-failed-stack-delete`.

Without the flag, `deploy_stack` prints the stack's resources that are not yet
`DELETE_COMPLETE` (logical id, type, status, physical id), names the stack and
its status, and returns failure. In an `--all` run the stacks that depend on it
are skipped and the run exits non-zero; in `--backend-only`, `--frontend-only`
and single-stack runs the script exits at once. Nothing is deleted and
`cdk deploy` does not start for that stack.

With the flag, `deploy.sh` prints the same resource list, runs `delete-stack`,
and waits for `stack-delete-complete`. If `delete-stack` or the wait fails (for
example a retained fixed-name resource blocks the delete), the deploy fails for
that stack; it no longer carries on to a doomed `cdk deploy`. The same rule
applies to the clean-up between the two deploy attempts: a stack left in
`ROLLBACK_COMPLETE` by a failed first attempt is not deleted and retried unless
the flag is given. `REVIEW_IN_PROGRESS` stacks (an unexecuted change set, no
resources) are still reset without the flag.

Read the printed resources before you pass the flag. Resources a failed create
left behind with a fixed name (an S3 bucket, a log group, a table) will block
the next create. See the runbook
[Stack in ROLLBACK_COMPLETE or DELETE_FAILED](RUNBOOKS.md#failed-stack-delete).

### 4. Provenance record (`deployment-manifest.json`)

After a successful run, `deploy.sh` writes `deployment-manifest.json` at the
repo root capturing `environment`, `git_branch`, resolved `git_sha` (short) and
`git_full_sha` (the same value as the `GitSha` stack tag below),
`git_dirty`, `expected_ref`, `deployer`, the concrete `stacks` deployed, and
`started_at`/`completed_at` timestamps and the `smoke` result — so what is running can be **read**
rather than recalled from scrollback. The file is **gitignored** (matched by the
`deployment-*.json` rule in `.gitignore`), so it is never committed. It is
written only after the stacks deployed — a refused or failed deploy writes no manifest. A run whose post-deploy smoke fails still writes it, with `smoke: failed`.

### 5. Deployment provenance — `GitSha` / `GitRef` stack tags

Every stack is tagged with the commit it was deployed from, so "is fix X
deployed to `<env>`?" is answerable from CloudFormation alone, on any machine
with the repo cloned — no access to the deploy host's manifest required.
`deploy.sh` passes `--context gitSha=$(git rev-parse HEAD) --context
gitRef=<branch>` to every `cdk deploy`/`diff`/`list`, and `backend/bin/app.ts`
applies them as `GitSha`/`GitRef` tags at the App scope (see
`backend/lib/git-provenance.ts`). The CDK app never shells out to git: when
neither the context nor the `CITADEL_GIT_SHA`/`CITADEL_GIT_REF` env fallback is
set (e.g. a `cdk synth` outside `deploy.sh`), the tags read `unknown` rather
than failing synth.

```bash
# 1. Read the deployed sha from the stack tags
aws cloudformation describe-stacks --stack-name citadel-backend-<env> \
  --query 'Stacks[0].Tags'                       # all tags, incl. GitSha/GitRef
sha=$(aws cloudformation describe-stacks --stack-name citadel-backend-<env> \
  --query "Stacks[0].Tags[?Key=='GitSha'].Value" --output text)

# 2. Is commit <fix> contained in what is running?
git fetch --all --quiet
git merge-base --is-ancestor <fix-sha> "$sha" && echo "deployed" || echo "NOT deployed"
```

A `GitSha` of `unknown` means the stack was last deployed outside `deploy.sh`
(or from a checkout without git history); fall back to the manifest or the
`LastUpdatedTime` heuristic in that case. Because the tag is applied per stack,
check the stack that owns the resource the fix touched — stacks deployed in
separate `deploy.sh <stack>` runs can legitimately carry different shas.

The tags are skipped on resource types where `Tags` is
Update-requires-Replacement (`PROVENANCE_TAG_EXCLUDED_RESOURCE_TYPES` in
`backend/lib/git-provenance.ts`, currently `AWS::OpenSearchServerless::Collection`),
because a sha change would otherwise replace the resource — the custom-named
`KbCollection` replacement rolled back `citadel-services-dev` this way. As a
backstop, `deploy.sh` runs a replacement gate right after the deletion gate: if
the `cdk diff` shows a hard replacement (a `[~] ... replace` resource line or a
`(requires replacement)` property), it prints the lines under
`✗ Hard replacement detected` and refuses; re-run with `--allow-replacements`
to proceed. Conditional `may be replaced` annotations do not trigger the gate.
The first deploy that holds the tenant runner function (CIT-866) needs the flag:
[RUNBOOKS.md](RUNBOOKS.md#citadel-agent-runner-failures) says when to pass it.

### 6. Post-deploy smoke

After an `--all` or `--backend-only` deploy (and unless `--no-verify` is passed),
`deploy.sh` runs `npm run smoke --prefix backend`
(`backend/scripts/smoke/deployed-smoke.mjs`) against the environment it just
deployed: Cognito auth, the subscription authorizers (project, workflow progress,
app status), a chat round-trip, a tool run, the Echo Demo workflow and the
blueprint catalog. A failing check,
a timeout (`SMOKE_TIMEOUT_SECONDS`, default 600) or a missing backend stack
output fails the run with exit 1. The stacks stay deployed; fix forward or use
the Rollback workflow. The JSON report is written to
`deployment-smoke-report.json` (gitignored) and the manifest records
`smoke` as `passed`, `failed`, `skipped` or `not_configured`.

The user pool, client and AppSync URL are read from the `citadel-backend-<env>`
stack outputs. The rest comes from the environment: `SMOKE_USERNAME`,
`SMOKE_PASSWORD` (a dedicated smoke user), `SMOKE_PROJECT_ID`,
`SMOKE_ECHO_WORKFLOW_ID` and `SMOKE_TOOL_ID` (see
`backend/scripts/smoke/README.md`). When any of them is unset, `dev` and `test`
skip the smoke with a warning; every other environment fails the run, and
`--no-verify` is the explicit opt-out. `SMOKE_TOOL_ID` is optional: `deploy.sh`
defaults it to `smoke-echo-tool`, the id the seeder registers, so only the user
and project fixtures are operator-supplied.

<a id="smoke-result-metric"></a>**Smoke result metric and alarm.** After every
smoke that ran, `deploy.sh` publishes one datapoint of `Citadel/Deploy`
`SmokeFailed` (Count, dimension `Environment`): 1 when the smoke step failed
(a failed check, a timeout, a missing stack output, or fixtures not configured
outside `dev` and `test`), 0 when it passed. A smoke that did not run
(`--no-verify`, a frontend-only or single-stack deploy, `dev` or `test` without
fixtures) and `--dry-run` publish no `SmokeFailed`. A smoke that was skipped or
that ran also publishes `Citadel/Deploy` `SmokeSkipped`: 1 when `dev` or `test`
skipped the smoke for missing fixtures, 0 when the smoke ran (passed or failed).
Fixtures missing in any other environment publish `SmokeFailed` 1 and no
`SmokeSkipped`. No alarm
reads `SmokeSkipped` ([RUNBOOKS.md](RUNBOOKS.md#a-skipped-smoke-citadel-deploy-smokeskipped)). The telemetry stack alarm
`citadel-deploy-smoke-failed-<env>` notifies the alarm topic on a 1 (triage:
[RUNBOOKS.md](RUNBOOKS.md#citadel-deploy-smoke-failed)), so a failed probe no
longer reaches only the person who ran `deploy.sh`. Missing data does not
breach, and the first datapoint appears on the next deploy that runs the
smoke. The publish is best effort: a failure prints a warning and never
changes the smoke result or the exit code.

The principal that runs `deploy.sh` needs `cloudwatch:PutMetricData` with the
condition `cloudwatch:namespace` equal to `Citadel/Deploy`. The action has no
resource-level permissions, so the resource is `*`. This repository defines no
deploy role (the Deploy and Rollback workflows assume the role in the
`AWS_ROLE_ARN` secret, which is created outside it), so add the statement to
that role, and to the credentials you use for a local run. Without it the
publish warns and the alarm sees nothing.

The smoke echo tool is seeded in every environment, `prod` included, as the
registry record `smoke-echo-tool`.
<a id="smoke-fixture-approval"></a>**Smoke fixture approval.** In an
environment whose registry has no auto-approval the record lands
`PENDING_APPROVAL`; an admin approves it once per environment on the
`/approvals` page (the seeder never approves its own record and logs an
`ACTION REQUIRED` line in the `SeedSmokeEchoToolFunction` log group). The
seeder adopts or updates only a record carrying its marker
(`citadelFixture=smoke-echo-tool`); a same-named record without it is left
untouched, so rename or delete that record first. The smoke user should be a
dedicated user with access only to the smoke project (no customer data).

### 7. Mode parameter snapshot

Four SSM parameters hold an enforcement mode that an operator sets:
`/citadel/governance/enforce/<env>`, `/citadel/governance/effective_at/<env>`,
`/citadel/authz/live-membership/<env>` and `/citadel/authz/role-gate/<env>`.
The first deploy that moves one of them to a create-only seed deletes its
CloudFormation-managed copy ([RUNBOOKS.md](RUNBOOKS.md#mode-parameters-after-deploy)),
and `effective_at` holds a timestamp nobody can guess. So before the diff,
in `--all` and `--backend-only` runs and in a single-stack run of the backend or
governance stack, `deploy.sh`:

- reads the four parameters (`ssm:GetParameter`, read-only; each ends `present`,
  `absent` or `error`), writes them to `deployment-mode-parameters.json`
  (gitignored by the `deployment-*.json` rule, uploaded by `deploy.yml` and
  `rollback.yml`, and named in the manifest as `mode_parameters_snapshot`), and
  prints one ready-to-run restore command per present parameter, for example
  `aws ssm put-parameter --name /citadel/governance/enforce/<env> --type String --value 'strict' --overwrite --region <region>`;
- uses the recorded value in the post-deploy warning when a parameter is
  missing afterwards;
- refuses the deploy when the `cdk diff` deletes one of the four parameters and
  its snapshot ended in `error` (not `absent`), because the value would be lost.
  `--allow-deletions` does not lift this refusal; `--allow-unsnapshotted-mode-parameters`
  does, once you have recorded the value yourself. A snapshot error for a
  parameter the diff leaves alone is only a warning.

`deploy.sh` never writes a mode parameter. The values are not secrets.

### 8. Permissions boundary preflight

The gateway stack (publish handler) and the arbiter stack (credential vender,
worker wrapper) hold the role-minting grants, which only work on roles that carry
their family permissions boundary
([POLICY_MANAGER.md](POLICY_MANAGER.md#rolling-out-the-boundaries)). Right after
the backend stack (it creates the boundary policies), `--all` and
`--backend-only` runs `npm run boundaries:check --prefix backend`, and a
single-stack deploy of the arbiter or gateway stack runs it first. The check
lists the `citadel-agent-*`, `citadel-ds-*`, `citadel-int-*` and `citadel-imp-*` roles read-only
(`iam:ListRoles`, `iam:GetRole`, `iam:GetPolicy`) and ends:

| Exit | Meaning | `deploy.sh` |
|------|---------|-------------|
| 0 | every minted role carries its family boundary | continues; the stack order is unchanged |
| 1 | a role lacks its boundary, or an error or conflict | skips the gateway and arbiter stacks (and what depends on the arbiter), fails the run and prints the attach command (`--dry-run`, then `--apply`) |
| 3 | the boundary policies do not exist yet (first rollout) | same, with the hint to deploy `citadel-backend-<env>` first |
| other, or no `npm` | the check could not run | fails closed, same as exit 1 |

`--allow-unbounded-roles` turns the refusal into a warning. Stacks that mint no
roles (projects, registry, services, governance) still deploy.

### 9. CDK bootstrap preflight

Before any build, `deploy.sh` reads `/cdk-bootstrap/<qualifier>/version` (the
parameter the CDK CLI reads) in `CDK_DEFAULT_REGION` and, when the edge stack is
in scope (`--all`, `--frontend-only`, or a single edge or frontend stack), in
us-east-1. The qualifier is `@aws-cdk/core:bootstrapQualifier` from
`backend/cdk.json` when set (today it is not), else `hnb659fds`. A missing
parameter stops the run with the exact `npx cdk bootstrap aws://<account>/<region>`
command; an `AccessDenied`, expired credentials or a region error fails closed
and names the cause. The check is read-only and also runs under `--dry-run`.
`deploy.sh` never bootstraps for you: `cdk bootstrap` creates IAM roles, a bucket
and a repository.

### Deploy pipelines

`.github/workflows/deploy.yml`, `.github/workflows/rollback.yml` and
`buildspec-deploy.yml` run `./deploy.sh --expect-ref <commit> --all` and
nothing else that deploys; `scripts/__tests__/no-cdk-deploy-outside-deploy-sh.test.js`
fails when one of them runs `cdk deploy` itself. In GitHub Actions, `deploy.yml`
waits for the whole CI workflow (split gates included), then runs in the GitHub
environment you chose, on an arm64 runner. Configure required reviewers on the
`staging` and `prod` GitHub environments: that is the approval step, and the
`deploy.sh` deletion and replacement gates then review the diff. `rollback.yml`
runs the split gates on the ref it redeploys and takes `allow_deletions` and
`allow_replacements` inputs (default false). `deploy.yml` takes the same two
inputs plus `no_verify` (skip the post-deploy smoke), all default false, and
turns each into the matching `deploy.sh` flag; `--no-verify` reaches `deploy.sh`
only through that gated input. A diff that deletes the governance or authz mode
parameters (the create-only seed migration) needs `allow_deletions`; read the
snapshot in `deployment-mode-parameters.json` first. `deploy.sh` passes
`--require-approval never` to `cdk deploy` because cdk's own broadening prompt
cannot be answered in a pipeline; the approval and diff gates above replace it.
The deploy role needs `ssm:PutParameter` for the API-key pepper,
`cloudwatch:PutMetricData` for the `Citadel/Deploy` namespace (the smoke result
metric, [section 6](#6-post-deploy-smoke)), and the runner needs Docker. The preflights add read-only permissions: `ssm:GetParameter` on
the four mode parameters and on `/cdk-bootstrap/*/version` in the home region and
in us-east-1, and `iam:ListRoles`, `iam:GetRole` and `iam:GetPolicy`.

### RETAIN on data-bearing resources — the tradeoff, and recovery

To make the divergent-branch deletion path **loud instead of silent**, the
data-bearing stores carry `RemovalPolicy.RETAIN` and (for DynamoDB)
`deletionProtection`:

| Resource | Stack | Protected | Rationale |
|----------|-------|-----------|-----------|
| `citadel-executions-*` | backend | RETAIN + deletionProtection | Workflow execution history. |
| `citadel-governance-ledger-*` | arbiter | RETAIN + deletionProtection (keeps the row TTL, 365 days by default) | Accountability/audit ledger. |
| `citadel-ledger-export-*` (S3) | arbiter | RETAIN, versioned, SSE-KMS (key RETAIN), S3 Object Lock | Archive of every ledger row, written every 6 hours by the ledger export (CIT-569), kept beyond the table TTL. Lock mode and length: see "Ledger export" below. |
| `citadel-tool-execution-ledger-*` | arbiter | RETAIN + deletionProtection (keeps row TTL) | Live in-flight idempotency state. |
| `citadel-approval-policies-*` | arbiter | RETAIN + deletionProtection (no TTL) | Per-organisation approval policies (CIT-031). A silent delete would turn every configured `deny` and `require_approval` into allowed. |
| `citadel-tool-results-*` (S3) | arbiter | RETAIN (KMS key already RETAIN; 7-day object TTL kept) | Offloaded results referenced by unexpired ledger rows. |
| `citadel-agent-releases-*`, `citadel-environment-release-pointers-*`, `citadel-environment-release-pointer-history-*`, authority/contracts/case-law/constitutional tables | backend/arbiter/governance | RETAIN + deletionProtection (already) | Release + governance state/history. |
| **`citadel-smoke-idempotency-*`** | arbiter | **EXCLUDED — stays DESTROY** | Disposable, self-cleaning 24h-TTL smoke fixture holding no data worth recovering. Protecting it would only create an orphan that blocks a later re-add. |

### Ledger export (CIT-569)

Governance ledger rows (findings, approval grants, approval consumption markers,
audit rows) expire through the table's `ttl` after **365 days by default**, or
the number of days `LEDGER_RETENTION_DAYS` sets ([Ledger retention](#ledger-retention-cit-649);
`arbiter/governance/retention.py` and `backend/src/utils/ledger-retention.ts`,
pinned equal by a test). A scheduled Lambda (`arbiter/ledgerExport`, every 6
hours) copies every inserted row to the `citadel-ledger-export-<env>-<account>-<region>`
bucket with DynamoDB's own point-in-time export (a full export first, then
incremental ones; no table read capacity is used). The bucket is versioned,
SSE-KMS encrypted with its own rotating key, blocks public access, and has S3
Object Lock with a default retention, so an archived export cannot be altered
or deleted during that period. Restore and query: [runbooks section
`citadel-ledger-export-lag`](RUNBOOKS.md#citadel-ledger-export-lag).

Two archive settings, read at synth time (an invalid value fails the synth); see
`backend/.env.example`. The table's own row TTL is a third setting,
[`LEDGER_RETENTION_DAYS`](#ledger-retention-cit-649):

| Variable | Values | Default | Notes |
|---|---|---|---|
| `LEDGER_EXPORT_LOCK_MODE` | `governance` \| `compliance` (any case; unset or empty means `governance`) | `governance` | Selects the Object Lock mode of the bucket's default retention. Governance lets a principal with `s3:BypassGovernanceRetention` shorten or remove a lock. **Compliance cannot be shortened or removed by anyone, the account root included, until the retention ends.** See the recommendation below. |
| `LEDGER_EXPORT_RETENTION_DAYS` | positive integer | `2555` (7 years) | Applied as the bucket's default Object Lock retention. Setting it higher later does not extend objects already locked. |

**Which mode to use.** Start with `governance`, the default. It keeps the archive immutable for ordinary principals while a wrong retention length or a mis-targeted export can still be corrected by someone holding `s3:BypassGovernanceRetention`. Once the retention length is settled and the first exports are verified (see below), set `LEDGER_EXPORT_LOCK_MODE=compliance` for a regulated production environment: only compliance protects the archive from a privileged insider or a stolen admin credential, which is what an auditor asks about. Before the switch, agree the retention length (`LEDGER_EXPORT_RETENTION_DAYS`), because a compliance lock cannot be shortened, and the archived data and the bucket cannot be deleted before it ends.

The switch changes only the bucket's default retention, so it applies to objects written after the deploy; objects already locked keep the mode and date they were written with. Set the variable in `backend/.env`, in the shell, or, for the GitHub deploy and rollback workflows, as an environment variable named `LEDGER_EXPORT_LOCK_MODE` (and `LEDGER_EXPORT_RETENTION_DAYS`) on the target GitHub environment. Set the same values on every route that deploys the environment: a deploy or rollback with a different value changes the default retention.

Prerequisites and first run: point-in-time recovery is on for the ledger table
(it is). The Lambda's first run starts a full export. Before relying on it in
production, run the go-live verification in a non-production environment and
again after the first deploy to production:
`cd backend && npm run verify:ledger-export -- --environment <env>`. It starts
the export, waits for it, and checks the objects, the SSE-KMS key, decryption
and Object Lock retention; see [Go-live verification in the runbooks](RUNBOOKS.md#ledger-export-go-live-verification)
for what it proves and the permissions it needs. The export
lag alarm (`citadel-ledger-export-lag`) treats missing data as missing and
notifies on `ALARM` and on `INSUFFICIENT_DATA`. On a new environment it stays in
`INSUFFICIENT_DATA` until the first scheduled run (up to 6 hours after the
schedule rule is created). A dev test on 2026-12-06 saw no notification in that
initial state over its 6-minute window; see
[citadel-ledger-export-lag](RUNBOOKS.md#citadel-ledger-export-lag). Check that
it is `OK` after that run. `INSUFFICIENT_DATA` after it has been `OK` means the
Lambda stopped reporting.

For the two operational stores (tool-execution ledger, tool-results bucket) the
prior design deliberately chose DESTROY as "operational, not audit". RETAIN
deliberately reverses that per the approved findings: the row/object TTLs still
self-expire contents, so only the **silent whole-store teardown** is blocked.

**The tradeoff (must understand before operating):** RETAIN converts a *silent
data loss* into an **orphaned resource**. The next deploy that re-adds the same
logical resource then fails **loudly** with `… already exists`
(`AlreadyExists`). That loud failure replacing a silent one is the entire point.

**Recovery when a re-add hits `AlreadyExists`:**

1. Confirm the orphaned resource genuinely holds data you need
   (`aws dynamodb scan --max-items 1 …` / `aws s3 ls …`). If it is empty and
   disposable, delete it manually and redeploy.
2. Otherwise **import** the orphan back under CloudFormation management:
   `cdk import <stack>` (map the logical id to the existing physical name), then
   redeploy — the stack resumes ownership with data intact.
3. If import is not viable, **rename** the logical resource (new physical name),
   deploy to create the fresh resource, then migrate/backfill data from the
   orphan and decommission it.

### Ledger retention (CIT-649)

Every governance ledger row and approval grant carries a DynamoDB `ttl`, and
the table deletes the row once it passes. `LEDGER_RETENTION_DAYS` sets that
window for the environment. It is read at synth time and passed to every
function that writes a ledger row or an approval grant as an environment
variable of the same name.

| Variable | Values | Default | Notes |
|---|---|---|---|
| `LEDGER_RETENTION_DAYS` | integer from `30` to `3650` (unset or empty means the default) | `365` | Days a ledger row or approval grant stays in the table. Anything else fails the synth with a message naming the value and the bounds. |

- **Lower bound, 30 days.** It is above every approval wait the ledger backs: a
  tool approval grant is valid for at most 24 hours and the longest approval
  policy timeout is 7 days, so a grant or its single-use consumption marker
  never expires while its approval can still be open. It also leaves 28 days
  between the export lag alarm (36 hours) and the first row expiring, to repair
  a stalled export before rows the archive does not hold yet are deleted.
- **Upper bound, 3650 days (ten years).** It keeps the `ttl` a sane epoch. Keep
  an audit trail for longer in the archive bucket (`LEDGER_EXPORT_RETENTION_DAYS`,
  default 2555), not in the table.
- **Scope overrides only lengthen.** `RETENTION_DAYS_BY_SCOPE`
  (`backend/src/utils/governance-ledger-writer.ts`) keeps the delete,
  approval-policy and role-assignment scopes at 365 days at least, so a setting
  below 365 shortens the other rows and leaves those at 365.
- **Rows already written keep their `ttl`.** The writer stamps the `ttl` when it
  writes the row. Changing the setting, up or down, does not rewrite rows that
  exist; it applies to rows written after the deploy.
- **The archive is separate.** The export bucket keeps its copy for
  `LEDGER_EXPORT_RETENTION_DAYS` whatever this setting is, so a shorter table
  window does not shorten the archive. The Ledger page reads the table, so it
  shows only rows still within this window.
- **A writer that does not receive the variable uses 365**, as before. The stacks
  set it on every writer: the agent-config, tool-config, user-management,
  organization, workflow, datastore, registry-agent-record, intake-orchestration,
  tool-approval and approval-policy resolvers, the app publish handler, the
  environment release pointer resolver, the agent release rollback evaluator,
  the eval drift finding writer, and the worker, supervisor and orchestration
  watchdog functions. Setting it changes the environment of those functions at
  the next deploy and nothing else.

Set it in `backend/.env`, in the shell, or, for the GitHub deploy and rollback
workflows, as an environment variable named `LEDGER_RETENTION_DAYS` on the target
GitHub environment. Set the same value on every route that deploys the
environment: a deploy or rollback with a different value changes the window for
rows written afterwards.

### Data-store egress allowlist (CIT-858)

The data-store connection test (`createDataStore`, `connectDataStore`, `testDataStoreConnection` and the scheduled health monitor) refuses destinations that are not public. `DATASTORE_EGRESS_ALLOWLIST` lets an operator admit named private hosts or ranges. It is read at synth time and passed as an environment variable of the same name to the data store resolver and the health monitor, and to no other function. A tenant cannot set it.

| Variable | Values | Default | Notes |
|---|---|---|---|
| `DATASTORE_EGRESS_ALLOWLIST` | JSON array of `{"host": "<dns name>", "ports": [<1-65535>, ...]}` or `{"cidr": "<address>/<bits>", "ports": [...]}` entries; at most 100 entries and 2000 characters | empty (public destinations only) | Anything that does not parse fails the synth with a message naming the setting. |

- **What an entry admits.** A destination in `10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`, `100.64.0.0/10` or `fc00::/7` (except `fd00:ec2::254`), on a listed port. Loopback, link-local and instance metadata (`169.254.0.0/16`), multicast, reserved, documentation, benchmarking, NAT64, 6to4 and IPv4-mapped addresses are never admitted, whatever the list says.
- **Matching.** A `host` entry matches the name exactly (case-folded, one trailing dot removed): no wildcard, substring, prefix or suffix. A `cidr` entry matches by prefix bits and its host bits must be zero.
- **It is only useful with a network path.** The data store resolver and the health monitor are not in a VPC (`backend/lib/backend-stack.ts`, `services-stack.ts`), so a private address is not routable from them today. An entry matters after those functions are attached to a VPC.
- **Change it** in `backend/.env`, in the shell, or as an environment variable on the GitHub deploy environment, and redeploy the backend and services stacks. The health monitor judges a stored store by the same list, so a store that was admitted goes to `ERROR` at its next probe if its entry is removed.

Details of what is refused and why: [DATASTORES_INTEGRATIONS.md](DATASTORES_INTEGRATIONS.md#connection-test-destinations).

## CDK feature flags

CDK changes some default behaviours behind feature flags. A flag that is not set in `backend/cdk.json` follows the legacy default of the installed `aws-cdk-lib`, and a new CDK release can add flags without anyone noticing. To keep the state explicit, every flag that was unset when this section was written is pinned in the `context` block of `backend/cdk.json` at the value it already had. Pinning does not change behaviour: synthesized templates are byte-identical before and after.

Every flag below is pinned to its legacy value (`false`, or `"strong"` for the cross-stack flag), not to the value CDK recommends for new projects. The recommended value would change generated resources and needs its own reviewed deploy. To adopt one, change its value in `backend/cdk.json`, run `cdk synth` for the target environment, diff the templates against the previous synth, and read the stateful-resource diff before deploying.

To list flags that are not yet pinned (for example after upgrading `aws-cdk-lib`), run from `backend/`:

```bash
npx cdk flags --unstable=flags
```

Add each new flag to `backend/cdk.json` at its Effective value as shown in that table. Re-synth and confirm the templates do not change.

- `@aws-cdk-containers/ecs-service-extensions:enableDefaultLogDriver` = `false`. Not used by Citadel today. Turning it on would make ECS service extensions add an `awslogs` log driver when none is set.
- `@aws-cdk/aws-apigateway:logGroupDestinationArnWithoutWildcard` = `false`. Not used by Citadel today. Turning it on would drop the trailing `:*` from the API Gateway access-log destination ARN.
- `@aws-cdk/aws-appsync:appSyncGraphQLAPIScopeLambdaPermission` = `false`. Turning it on would add a `SourceArn` to the Lambda permission that CDK creates for a GraphQL API Lambda authorizer, so only that API can invoke it.
- `@aws-cdk/aws-appsync:useArnForSourceApiAssociationIdentifier` = `false`. Turning it on would use the ARN instead of the id to identify merged-API source associations. Citadel does not use merged APIs.
- `@aws-cdk/aws-batch:defaultToAL2023` = `false`. Not used by Citadel today. Turning it on would make EC2 Batch compute environments default to Amazon Linux 2023 instead of Amazon Linux 2.
- `@aws-cdk/aws-cloudfront:defaultFunctionRuntimeV2_0` = `false`. Turning it on would make CloudFront Functions default to the `cloudfront-js-2.0` runtime. Citadel defines no CloudFront Functions.
- `@aws-cdk/aws-cloudfront:defaultViewerProtocolPolicyRedirectToHttps` = `false`. Turning it on would make a Distribution behavior redirect HTTP to HTTPS when no viewer protocol policy is given. Citadel's frontend distribution is a `CfnDistribution` that sets `redirect-to-https` explicitly, so templates would not change.
- `@aws-cdk/aws-cloudwatch-actions:changeLambdaPermissionLogicalIdForLambdaAction` = `false`. Turning it on would put the alarm id into the logical id of the Lambda permission created for a CloudWatch alarm Lambda action. That renames the permission resource, so CloudFormation would replace it on the next deploy. Citadel's alarms use SNS actions, not Lambda actions, so templates would not change today.
- `@aws-cdk/aws-codepipeline-actions:useNewDefaultBranchForCodeCommitSource` = `false`. Not used by Citadel today. Turning it on would make the CodeCommit source action default to the branch `main`.
- `@aws-cdk/aws-codepipeline:crossAccountKeysDefaultValueToFalse` = `false`. Not used by Citadel today. Turning it on would stop pipelines from creating a cross-account KMS key by default.
- `@aws-cdk/aws-codepipeline:defaultPipelineTypeToV2` = `false`. Not used by Citadel today. Turning it on would make new pipelines default to type V2.
- `@aws-cdk/aws-dynamodb:resourcePolicyPerReplica` = `false`. Turning it on would let a global table (`TableV2`) carry a separate resource policy per replica instead of copying the source policy to all replicas. Citadel does not use replicas.
- `@aws-cdk/aws-dynamodb:retainTableReplica` = `false`. Turning it on would make a table replica follow the removal policy of its source table. Citadel does not use replicas.
- `@aws-cdk/aws-ec2:bastionHostUseAmazonLinux2023ByDefault` = `false`. Not used by Citadel today. Turning it on would make `BastionHostLinux` use Amazon Linux 2023 instead of Amazon Linux 2.
- `@aws-cdk/aws-ec2:ec2SumTImeoutEnabled` = `false`. Not used by Citadel today. Turning it on would add `initOptions.timeout` and `resourceSignalTimeout` together instead of using only one of them.
- `@aws-cdk/aws-ec2:requirePrivateSubnetsForEgressOnlyInternetGateway` = `false`. Not used by Citadel today. Turning it on would create an egress-only internet gateway in a dual-stack VPC only when private subnets exist.
- `@aws-cdk/aws-ecs-patterns:secGroupsDisablesImplicitOpenListener` = `false`. Not used by Citadel today. Turning it on would stop ECS patterns from opening the load balancer listener to the world when custom security groups are given.
- `@aws-cdk/aws-ecs-patterns:uniqueTargetGroupId` = `false`. Not used by Citadel today. Turning it on would give ECS pattern target groups unique ids so a load balancer can be replaced without a name clash.
- `@aws-cdk/aws-ecs:reduceEc2FargateCloudWatchPermissions` = `false`. Not used by Citadel today. Turning it on would grant ECS tasks CloudWatch Logs permissions only when a log group is configured.
- `@aws-cdk/aws-ecs:removeDefaultDeploymentAlarm` = `false`. Not used by Citadel today. Turning it on would remove the default deployment alarm settings from ECS services.
- `@aws-cdk/aws-ecs:removeEmptyLoadBalancers` = `false`. Not used by Citadel today. Turning it on would render an empty `LoadBalancers` array on an ECS service that has no target groups.
- `@aws-cdk/aws-efs:mountTargetOrderInsensitiveLogicalId` = `false`. Not used by Citadel today. Turning it on would tie EFS mount-target logical ids to their subnet, so subnet order stops mattering.
- `@aws-cdk/aws-eks:defaultToAL2023` = `false`. Not used by Citadel today. Turning it on would make EKS managed node groups default to Amazon Linux 2023.
- `@aws-cdk/aws-eks:nodegroupNameAttribute` = `false`. Not used by Citadel today. Turning it on would drop the cluster-name prefix from the EKS node group `nodegroupName` attribute.
- `@aws-cdk/aws-eks:useNativeOidcProvider` = `false`. Not used by Citadel today. Turning it on would make EKS v2 clusters use the native `AWS::IAM::OIDCProvider` resource instead of a custom resource.
- `@aws-cdk/aws-elasticloadbalancingV2:albDualstackWithoutPublicIpv4SecurityGroupRulesDefault` = `false`. Not used by Citadel today. Turning it on would make the default load-balancer security group allow IPv6 ingress from anywhere.
- `@aws-cdk/aws-elasticloadbalancingv2:networkLoadBalancerWithSecurityGroupByDefault` = `false`. Not used by Citadel today. Turning it on would create Network Load Balancers with a security group by default.
- `@aws-cdk/aws-elasticloadbalancingv2:usePostQuantumTlsPolicy` = `false`. Not used by Citadel today. Turning it on would make HTTPS/TLS listeners default to a post-quantum TLS policy.
- `@aws-cdk/aws-events:requireEventBusPolicySid` = `false`. Turning it on would make `EventBus.grantPutEventsTo()` write a resource-policy statement with a Statement ID when the grantee is a service principal. Citadel calls it with Lambda functions, which use identity policies.
- `@aws-cdk/aws-iam:importedUserAndGroupStackSafeDefaultPolicyName` = `false`. Not used by Citadel today. Turning it on would put the stack name into the default policy name of an imported IAM user or group.
- `@aws-cdk/aws-iam:oidcRejectUnauthorizedConnections` = `false`. Not used by Citadel today. Turning it on would make the CDK OIDC provider custom resource reject unauthorized TLS connections.
- `@aws-cdk/aws-kms:applyImportedAliasPermissionsToPrincipal` = `false`. Turning it on would make grants on a KMS alias imported by name use a `kms:ResourceAliases` condition on the principal. Citadel does not import KMS aliases.
- `@aws-cdk/aws-kms:reduceCrossAccountRegionPolicyScope` = `false`. Turning it on would narrow the IAM policy created by a KMS key grant to that one key instead of all keys in the account and region. This would change IAM policies only for cross-account or cross-region grants.
- `@aws-cdk/aws-lambda-nodejs:sdkV3ExcludeSmithyPackages` = `false`. Not used by Citadel today. Citadel uses no `NodejsFunction`. Turning it on would exclude `@smithy` packages together with `@aws-sdk` from bundles.
- `@aws-cdk/aws-lambda-nodejs:useLatestRuntimeVersion` = `false`. Not used by Citadel today. Citadel uses no `NodejsFunction`; the Node.js runtime is set in `backend/lib/runtime-constants.ts`.
- `@aws-cdk/aws-lambda:useCdkManagedLogGroup` = `false`. Turning it on would make CDK create and own a CloudWatch log group for each Lambda function that does not set one. Functions without an explicit log group would gain a new log-group resource, so templates would change.
- `@aws-cdk/aws-opensearchservice:enableOpensearchMultiAzWithStandby` = `false`. Not used by Citadel today. Turning it on would let OpenSearch domains use Multi-AZ with Standby.
- `@aws-cdk/aws-rds:auroraClusterChangeScopeOfInstanceParameterGroupWithEachParameters` = `false`. Not used by Citadel today. Turning it on would change the construct scope of Aurora instance parameter groups.
- `@aws-cdk/aws-rds:setCorrectValueForDatabaseInstanceReadReplicaInstanceResourceId` = `false`. Not used by Citadel today. Turning it on would make a read replica report `DbiResourceId` instead of `DbInstanceArn` as its `instanceResourceId`.
- `@aws-cdk/aws-route53-patterns:useDistribution` = `false`. Not used by Citadel today. Turning it on would make Route 53 patterns use `Distribution` instead of `CloudFrontWebDistribution`.
- `@aws-cdk/aws-route53-targets:userPoolDomainNameMethodWithoutCustomResource` = `false`. Not used by Citadel today. Turning it on would resolve a Cognito user pool domain DNS name without a custom resource.
- `@aws-cdk/aws-s3:publicAccessBlockedByDefault` = `false`. Turning it on would set every `BlockPublicAccess` option that is not given explicitly to `true`. Only a bucket that sets a partial combination would end up with more options enabled; Citadel's buckets that set `BLOCK_ALL` are unaffected.
- `@aws-cdk/aws-s3:setUniqueReplicationRoleName` = `false`. Not used by Citadel today. Turning it on would generate a unique role name for S3 object replication.
- `@aws-cdk/aws-signer:signingProfileNamePassedToCfn` = `false`. Not used by Citadel today. Turning it on would pass `signingProfileName` to `CfnSigningProfile`.
- `@aws-cdk/aws-stepfunctions-tasks:enableEmrServicePolicyV2` = `false`. Not used by Citadel today. Turning it on would use the `AmazonEMRServicePolicy_v2` managed policy for EMR tasks.
- `@aws-cdk/aws-stepfunctions-tasks:fixRunEcsTaskPolicy` = `false`. Not used by Citadel today. Turning it on would make the Step Functions ECS run-task policy reference the task definition instead of building the ARN by hand.
- `@aws-cdk/aws-stepfunctions:useDistributedMapResultWriterV2` = `false`. Not used by Citadel today. Turning it on would make a `DistributedMap` use the `resultWriterV2` property.
- `@aws-cdk/core:annotationsInValidationReport` = `false`. Turning it on would include construct warnings and errors in the policy-validation report. Only the report output changes, not the templates.
- `@aws-cdk/core:aspectPrioritiesMutating` = `false`. Turning it on would run the Aspects that the CDK library adds on its own at the `MUTATING` priority instead of the default. That can change the order in which aspects modify resources, so it needs a template diff before adoption.
- `@aws-cdk/core:cfnIncludeRejectComplexResourceUpdateCreatePolicyIntrinsics` = `false`. Not used by Citadel today. Turning it on would make `cfn-include` fail on templates with non-primitive intrinsics in Update or Create policies.
- `@aws-cdk/core:defaultCrossStackReferences` = `"strong"`. Controls how a stack reads a value from another stack. `strong` (pinned here, and the effective value today) uses ExportWriter/ExportReader custom resources that publish values through SSM parameters, and it stops the producing stack from being deleted while another stack still reads it. Setting `weak` would read stack outputs directly with `Fn::GetStackOutput`, so a producing stack could be deleted independently. `both` is a transitional mode for moving from strong to weak (set `both`, deploy, then set `weak`). Changing it rewrites every cross-stack reference in all ten stacks and must be rolled out as its own deploy.
- `@aws-cdk/core:enableAdditionalMetadataCollection` = `false`. Turning it on would let the CDK CLI collect a wider set of usage data. It does not change templates.
- `@aws-cdk/core:explicitStackTags` = `false`. Turning it on would require stack tags to be set explicitly on a `Stack` instead of being inherited from the `Tags.of(app)` calls in `backend/bin/app.ts`. It would need a tagging review before adoption.
- `@aws-cdk/core:validateAgainstDefaultRules` = `false`. Turning it on would treat CloudFormation validate findings as synth errors instead of warnings.
- `@aws-cdk/s3-notifications:addS3TrustKeyPolicyForSnsSubscriptions` = `false`. Turning it on would add an S3 trust statement to the KMS key policy used for SNS subscriptions on S3 notifications. It would change KMS key policies where that pattern is used.

### Bundling image pip warning (poetry / urllib3)

While bundling Python Lambda assets, `pip install` inside the build image can print a dependency-conflict warning that names `poetry` and `urllib3`. The warning is about packages preinstalled in the bundling base image (`public.ecr.aws/lambda/python`, see `backend/lib/python-build-image/Dockerfile`), not about Citadel's code: no Citadel requirements file lists `poetry`, and `urllib3` is only a transitive dependency. Neither package is part of the Lambda assets that get deployed. The warning is harmless: bundling completes and the deployed code is unaffected. It depends on the contents of the base image at pull time, so it may not appear on every build (`pip check` was clean in the `lambda/python:3.15` image on 2026-11-28).

The bundling image is already pinned, so the preinstalled packages do not change under you. The `FROM` line in `backend/lib/python-build-image/Dockerfile` carries a literal tag and digest (`public.ecr.aws/lambda/python:<tag>@sha256:...`). Dependabot reads that line and proposes a bump through the `docker` entry in `.github/dependabot.yml`. A test in `backend/lib/__tests__/runtime-constants.test.ts` fails when the tag differs from `PYTHON_RUNTIME` in `backend/lib/runtime-constants.ts`, so a bump to a new Python minor must change both. After any bump, re-run the layer import smoke test, because the bundled layer must still import cleanly under the target runtime and architecture.

## What Gets Deployed

### Backend Stack
- **DynamoDB Tables**: Projects, Organizations, Integrations, Agent Status, Agent Config
- **Cognito**: User Pool with groups (admin, org-admin, project_manager, architect, developer)
- **AppSync API**: GraphQL API with real-time subscriptions
- **Lambda Functions**: 27+ resolvers for API operations
- **EventBridge**: Event bus for agent coordination
- **S3 Buckets**: Document and code storage
- **Secrets Manager**: Integration credentials storage
- **SSM Parameter Store**: Integration configuration storage

### Projects Stack
- **Domain Resolvers**: Projects, conversations, documents, assessment, design-progress, planning (split from backend; attaches to the backend AppSync API)

### Registry Stack
- **Domain Resolvers**: Agent registry, agent import, fabricator requests/queue, app CRUD and API keys (split from backend; attaches to the backend AppSync API)

### Services Stack
- **Bedrock AgentCore Agents**: 4 AI agents (Assessment, Design, Planning, Implementation)
- **AgentCore Gateway**: MCP gateway for integrations
- **Knowledge Base**: OpenSearch Serverless for document search
- **ECR Repositories**: Container images for agents

### Governance Stack
- **Governance Resolvers**: ADRs, execution specifications, interrogation rounds, assessments, program reviews
- **KMS + S3**: Encrypted transcript storage and governance surfaces

### Edge Stack
- **WAFv2 web ACL** (`CLOUDFRONT` scope, us-east-1): AWS managed common, known-bad-inputs and IP-reputation rule groups plus a per-IP rate rule
- **CloudWatch log group** `aws-waf-logs-citadel-<env>`: web ACL logs, 90-day retention, credentials redacted

### Frontend Stack
- **S3 Bucket**: Static website hosting, read through CloudFront Origin Access Control
- **CloudFront**: CDN distribution protected by the edge stack's web ACL
- **Lambda@Edge**: Routing and authentication

### Arbiter Stack
- **Orchestration**: Agent coordination system
- **Worker Agents**: Task execution agents
- **Fabricator**: Dynamic agent creation

### Telemetry Stack
- **Cost Ledger**: Model invocation cost tracking with cost query API and budgets
- **Observability APIs**: Trace query and replay-package endpoints, platform-health dashboard and SLO alarms

### Gateway Stack
- **Gateway Configuration**: AgentCore Gateway setup
- **OAuth Configuration**: Gateway authentication
- **Per-app API throttling**: `POST /invoke` route limit applied to each published app's HTTP API

## Automatic Seeding

During first deployment, the following are automatically created:

### Organizations
- Default
- Engineering
- Product
- Operations

### Admin User
- Email: From `ADMIN_EMAIL` env var or `--admin-email` deploy flag
- Password: Auto-generated by AWS Secrets Manager (temporary — must change on first login)
- Organization: Default
- Role: admin
- Email verified: Yes
- Membership: the seed function also writes the admin's `UserOrgMembership` row (organisation `Default`, role `admin`, CIT-857). The token's organisation claim and the user listing read that row, so a fresh environment's admin keeps its organisation, and the console's Integrations, Data Stores and Team pages list the Default organisation's records. The write only fills a gap: it never replaces a row that exists, so an operator's move of the admin stands, and an environment seeded before CIT-857 keeps the operator step in [TENANCY.md](TENANCY.md).

### Cognito Groups
- admin
- org-admin
- project_manager
- architect
- developer

### Forcing a seeder re-run

All three seed custom resources (agent config in the arbiter stack, blueprints and eval suites in the backend stack) carry a `HealNonce` property read from CDK context `seedHealNonce`. Setting this to any new value forces CloudFormation to re-invoke the seeder on the next deploy, without any code change. The seeders are idempotent, so a re-run is always safe.

From the `backend/` directory:

```bash
npx cdk deploy citadel-arbiter-<env> -c seedHealNonce=$(date +%s)
npx cdk deploy citadel-backend-<env> -c seedHealNonce=$(date +%s)
```

The first command re-runs the agent config seeder (restores the four canonical agent rows and uploads their module files to S3). The second re-runs both the blueprint seeder and the eval-suites seeder.

Each seeder also carries a `SeedRunVersion` constant that is bumped in code when a merge itself should force a one-time re-run (e.g. to heal externally damaged rows). This is the code-change lever; `seedHealNonce` is the no-code-change operator lever.

## Post-Deployment

### 1. Get Application URL

Find the CloudFront URL in deployment outputs:

```bash
aws cloudformation describe-stacks \
  --stack-name citadel-frontend-dev \
  --query 'Stacks[0].Outputs[?OutputKey==`CloudFrontUrl`].OutputValue' \
  --output text
```

### 2. Retrieve Admin Password

The admin password is auto-generated by AWS Secrets Manager. Retrieve it with:

```bash
aws secretsmanager get-secret-value \
  --secret-id citadel/admin-password-dev \
  --query SecretString \
  --output text | python3 -c "import sys,json; print(json.load(sys.stdin)['password'])"
```

Or get the secret ARN from the stack outputs:

```bash
aws cloudformation describe-stacks \
  --stack-name citadel-backend-dev \
  --query 'Stacks[0].Outputs[?OutputKey==`AdminPasswordSecretArn`].OutputValue' \
  --output text
```

#### After the first sign-in, tombstone the spent value

The stored password is only a temporary one. Once the admin has signed in and set a new password, it is spent, but it stays readable in Secrets Manager. Overwrite it with a tombstone:

```bash
aws secretsmanager put-secret-value \
  --secret-id citadel/admin-password-<env> \
  --secret-string '{"email":"<admin email>","password":"SPENT-<ISO date>"}' \
  --region <region>
```

Overwrite the value instead of deleting the secret. CloudFormation manages the secret, so deleting it drifts the stack from its template, and the seed custom resource reads the secret when it creates the admin user. The tombstone keeps the secret in place and removes the usable credential. The step is manual and the cdk-nag SMG4 suppression for `AdminPasswordSecret` in `backend/bin/app.ts` cites it.

### 3. Access Application

Navigate to the CloudFront URL and login with:
- Email: Your `ADMIN_EMAIL`
- Password: The auto-generated password from Secrets Manager (see above)
- On first login, you will be prompted to change your password

### 3. Verify Integrations

1. Navigate to Integrations page
2. Verify you see all integration types:
   - **SaaS Connectors**: Confluence, Jira, ServiceNow, Slack, Microsoft, PagerDuty, Zendesk
   - **AWS Lambda**: Execute custom business logic
   - **AWS Services (Smithy)**: Direct AWS service access (DynamoDB, S3, Lambda, SQS, SNS)
   - **MCP Server**: External MCP-compatible servers

See [INTEGRATIONS.md](INTEGRATIONS.md) for detailed integration setup.

## Updating the Application

### Update Backend

```bash
cd backend
npm run build
npm run build:lambda
cd ..
./deploy.sh --backend-only --profile my-profile
```

### Update Frontend

```bash
cd frontend
npm run build
cd ..
./deploy.sh --frontend-only --profile my-profile
```

### Update Everything

```bash
./deploy.sh --all --profile my-profile
```

## Troubleshooting

### Missing Environment Variables

**Error**: "Missing required environment variables"

**Solution**: Ensure `backend/.env` exists and contains all required variables:
```bash
cp backend/.env.example backend/.env
# Edit and configure all required fields
```

### AWS Credentials Not Found

**Error**: "Unable to locate credentials"

**Solution**:
```bash
# Configure AWS CLI
aws configure --profile your-profile-name

# Or set environment variables
export AWS_ACCESS_KEY_ID=your-key
export AWS_SECRET_ACCESS_KEY=your-secret
export AWS_DEFAULT_REGION=ap-southeast-2
```

### Admin User Creation Failed

**Error**: "Admin user creation failed"

**Solution**: Check that:
- `ADMIN_EMAIL` is a valid email (set in `.env` or via `--admin-email` flag)
- The Secrets Manager secret `citadel/admin-password-{env}` was created successfully
- User doesn't already exist in Cognito
- The seed Lambda has permission to read from Secrets Manager

### Gateway Configuration Issues

**Error**: "AgentCore Gateway not configured"

**Solution**:
1. Verify Services Stack deployed successfully:
   ```bash
   aws cloudformation describe-stacks --stack-name citadel-services-dev
   ```
2. Check Gateway ID is exported from Services Stack
3. Redeploy backend stack to pick up the Gateway ID:
   ```bash
   ./deploy.sh --backend-only --profile your-profile
   ```

### Build Failures

**Frontend build failed**:
```bash
cd frontend
rm -rf node_modules package-lock.json
npm install
npm run build
```

**Backend build failed**:
```bash
cd backend
rm -rf node_modules package-lock.json
npm install
npm run build
npm run build:lambda
```

### CDK Bootstrap Required

**Error**: "This stack uses assets, so the toolkit stack must be deployed"

**Solution**:
```bash
cdk bootstrap aws://ACCOUNT-ID/REGION --profile your-profile
# The edge (WAF) stack always deploys to us-east-1, so bootstrap it too:
cdk bootstrap aws://ACCOUNT-ID/us-east-1 --profile your-profile
```

### Integration Creation Fails

**Error**: "Failed to create gateway target"

**Solution**:
1. Verify Services Stack deployed successfully and exported Gateway ID
2. Check Lambda function has permissions to call AgentCore APIs
3. Review CloudWatch logs:
   ```bash
   aws logs tail /aws/lambda/citadel-backend-IntegrationResolverFunction --follow
   ```
4. Redeploy backend stack to ensure Gateway ID is imported:
   ```bash
   ./deploy.sh --backend-only --profile your-profile
   ```

## Verification

### Verify Stacks

```bash
# Check all stacks
aws cloudformation list-stacks \
  --stack-status-filter CREATE_COMPLETE UPDATE_COMPLETE \
  --query 'StackSummaries[?contains(StackName, `citadel`)].StackName'
```

### Verify Gateway

```bash
# List gateways
aws bedrock-agentcore list-gateways --region ap-southeast-2

# Get gateway details
aws bedrock-agentcore get-gateway \
  --gateway-identifier your-gateway-id \
  --region ap-southeast-2
```

### Test GraphQL API

```bash
# Get API URL
API_URL=$(aws cloudformation describe-stacks \
  --stack-name citadel-backend-dev \
  --query 'Stacks[0].Outputs[?OutputKey==`GraphQLApiUrl`].OutputValue' \
  --output text)

echo "GraphQL API: $API_URL"
```

## Clean Up

To remove all deployed resources:

```bash
export ENVIRONMENT=dev
export AWS_PROFILE="your-profile"

# Delete stacks in reverse order
aws cloudformation delete-stack --stack-name citadel-frontend-${ENVIRONMENT}
aws cloudformation delete-stack --stack-name citadel-telemetry-${ENVIRONMENT}
aws cloudformation delete-stack --stack-name citadel-arbiter-${ENVIRONMENT}
aws cloudformation delete-stack --stack-name citadel-governance-${ENVIRONMENT}
aws cloudformation delete-stack --stack-name citadel-gateway-${ENVIRONMENT}
aws cloudformation delete-stack --stack-name citadel-services-${ENVIRONMENT}
aws cloudformation delete-stack --stack-name citadel-registry-${ENVIRONMENT}
aws cloudformation delete-stack --stack-name citadel-projects-${ENVIRONMENT}
aws cloudformation delete-stack --stack-name citadel-backend-${ENVIRONMENT}

# Clean local artifacts
./clean.sh
```

**Warning**: This will permanently delete all data including:
- DynamoDB tables and data
- S3 buckets and files
- Cognito users
- All configurations
- Integration credentials

## Advanced Usage

### Deploy to Multiple Environments

```bash
# Development
ENVIRONMENT=dev ./deploy.sh --profile dev-profile

# Staging
ENVIRONMENT=staging ./deploy.sh --profile staging-profile

# Production
ENVIRONMENT=prod ./deploy.sh --profile prod-profile
```

### Custom Stack Names

Stacks are named based on the `ENVIRONMENT` variable:
- `citadel-backend-{ENVIRONMENT}`
- `citadel-projects-{ENVIRONMENT}`
- `citadel-registry-{ENVIRONMENT}`
- `citadel-services-{ENVIRONMENT}`
- `citadel-gateway-{ENVIRONMENT}`
- `citadel-governance-{ENVIRONMENT}`
- `citadel-arbiter-{ENVIRONMENT}`
- `citadel-telemetry-{ENVIRONMENT}`
- `citadel-frontend-{ENVIRONMENT}`

### CI/CD Integration

For automated deployments:

```bash
#!/bin/bash
export ENVIRONMENT=prod
export CDK_DEFAULT_ACCOUNT=123456789012
export CDK_DEFAULT_REGION=us-east-1

./deploy.sh --all --admin-email admin@company.com
```

## Cost Estimate

**Monthly Cost (estimated for dev environment):**
- Lambda: ~$50-100 (based on usage)
- DynamoDB: ~$25-50 (on-demand pricing)
- S3: ~$5-10
- CloudFront: ~$10-20
- AppSync: ~$20-40
- Bedrock AgentCore: ~$100-200 (based on usage)
- OpenSearch Serverless: ~$50-100

**Total Estimated Monthly Cost:** $260-520 USD

*Note: Actual costs depend on usage patterns and data volume.*

## Security Best Practices

1. **Never commit `.env` files** - They contain sensitive configuration
2. **Admin password is auto-generated** - Retrieved from Secrets Manager after deployment, never stored in code
3. **Temporary password** - Admin must change password on first login
4. **Use IAM roles** - For production, use IAM roles instead of access keys
5. **Enable MFA** - For admin accounts in production
6. **Review permissions** - Regularly audit IAM policies
7. **Encrypt data** - All data is encrypted at rest and in transit
8. **Monitor logs** - Review CloudWatch logs for suspicious activity
9. **Use Secrets Manager** - Store sensitive data in AWS Secrets Manager
10. **Limit access** - Use least privilege principle for IAM policies
11. **Edge protection** - The frontend sits behind a WAF web ACL and the per-app APIs are throttled; see [Edge stack](#edge-stack-cloudfront-waf) and [Edge hardening decisions](#edge-hardening-decisions)

### Edge hardening decisions

What the cdk-nag suppressions for the edge hide, what was done, and what remains. Each remaining suppression names a `reviewBy` date in `backend/bin/app.ts` (or `backend/lib/arbiter-stack.ts`), and `backend/test/nag-suppression-review.test.ts` fails CI once a date has passed or lies more than a year ahead. To renew one, review it and move the date forward; to close one, fix the finding and delete the suppression.

| Finding | State | Why |
|---------|-------|-----|
| CFR2: no WAF on CloudFront | **Closed** | `citadel-edge-<env>` web ACL attached to the distribution (see [Edge stack](#edge-stack-cloudfront-waf)). |
| CFR7: legacy OAI | **Closed** | The origin uses Origin Access Control; the bucket policy grants `s3:GetObject` to `cloudfront.amazonaws.com` for this distribution's ARN only. |
| CFR1: no geo restriction | Open, review by 2027-03-31 | The allowed countries differ per deployment, so no list can be set in code. Set `geoRestriction` on the distribution if your deployment has one. |
| CFR4: default certificate pins TLSv1 | Open, review by 2027-03-31 | Needs an ACM certificate and a custom domain (CIT-327). `minimumProtocolVersion` is already `TLSv1.2_2021`, so a custom certificate takes effect when attached. |
| SMG4: `AdminPasswordSecret` | Open, review by 2027-03-31 | It holds only the temporary password for the seeded admin. Cognito forces a change at first sign-in, so the stored value is spent afterwards and rotating the secret would change no password. The operator tombstones the spent value after first sign-in (see [Retrieve Admin Password](#2-retrieve-admin-password)). |
| SMG4: `GatewayOAuthSecret` | Open, review by 2027-03-31 | It mirrors the Cognito app client secret copied in at create time. The Confluence path that reads it is Disabled (stack output `ConfluenceIntegrationStatus`). Cognito cannot regenerate an app client secret, so rotation means creating a new app client and updating its consumers together; no rotation Lambda for that exists. |
| COG8: Cognito threat protection | Owner decision 2026-12-08; review by 2027-03-31 | Both user pools stay on the Essentials feature plan (`FeaturePlan.ESSENTIALS`). Review by 2027-03-31, or before self sign-up is opened, whichever comes first. The CloudFront web ACL does not cover Cognito endpoints, so sign-in abuse protection is Cognito's built-in throttling and optional MFA. What Plus would add, what it costs and how to switch: [Cognito Plus (not enabled)](#cognito-plus-not-enabled). |
| IAM5 `Resource::*` (account-scoped actions) | Open, review by 2027-03-31 | Actions such as `sts:GetCallerIdentity` have no resource-level support. Each path was reviewed individually. |
| IAM5 KMS wildcards on the escalation topic | Open, review by 2027-03-31 | `Topic.grantPublish()` on a KMS-encrypted topic attaches `kms:GenerateDataKey*` and `kms:ReEncrypt*`; the resource is the topic key only. |

The CFR1 entry records the current position and is not an owner sign-off. An owner who wants a geo allow-list changes the code and deletes the suppression. The COG8 entry is an owner decision (2026-12-08): stay on Essentials and document Plus.

#### Cognito Plus (not enabled)

Citadel's two user pools use the Essentials feature plan. The plan decides which Cognito threat-protection features exist; Plus is not enabled on either pool.

**What Plus adds, and what Citadel lacks without it.** Plus adds threat protection: adaptive authentication (Cognito blocks a risky sign-in or asks for MFA), compromised-credentials detection, and exportable user activity logs. Without Plus, Citadel has no risk-based blocking, no check of sign-ins against known-leaked passwords, and no sign-in risk log. What protects sign-in today: self sign-up is off (admins create users), Cognito's built-in throttling, and optional MFA. MFA is optional, so a leaked password alone is enough to sign in to an account that has not enrolled MFA. Plus also lengthens point-in-time recovery and raises the SLA; see the AWS feature-plan page.

**Cost.** Plus is charged per monthly active user (MAU) and has no free tier. Prices below are the AWS list prices for direct sign-in as of 2026-12-08 and change over time; check [https://aws.amazon.com/cognito/pricing/](https://aws.amazon.com/cognito/pricing/) for your region and for SMS and email charges, which are extra.

| Feature plan | Price per MAU | 100 MAU | 1,000 MAU | 10,000 MAU |
|--------------|---------------|---------|-----------|------------|
| Essentials (current) | $0.015, first 10,000 MAU free | $0 | $0 | $0 |
| Plus | $0.020, no free tier | $2 per month | $20 per month | $200 per month |

**When to switch.** Move the main pool to Plus when any of these holds:

- Self sign-up is about to open (bots and credential stuffing become possible).
- A customer requires sign-in risk logs.
- Many tenants sign in with passwords and MFA is still optional for them.

Cost is not the obstacle at the sizes above.

**How to switch in this repo.** The property names come from the type definitions in `aws-cdk-lib/aws-cognito` (`user-pool.d.ts`, `FeaturePlan`, `StandardThreatProtectionMode`, `CustomThreatProtectionMode`):

1. In `backend/lib/backend-stack.ts`, on the `UserPool` (the user-facing pool), change `featurePlan: cognito.FeaturePlan.ESSENTIALS` to `cognito.FeaturePlan.PLUS`.
2. In the same props, add `standardThreatProtectionMode: cognito.StandardThreatProtectionMode.FULL_FUNCTION` (`AUDIT_ONLY` records risk without acting, a safe first step). The plan alone enables no threat protection; the default mode is `NO_ENFORCEMENT`. Set `customThreatProtectionMode` (`FULL_FUNCTION` or `AUDIT_ONLY`) only if the pool uses custom authentication flows. Do not also set the deprecated `advancedSecurityMode`; the construct rejects both together.
3. Delete the `AwsSolutions-COG8` suppression for `/${backendStack.stackName}/UserPool/Resource` in `backend/bin/app.ts` and its mirror in `backend/test/cog2-suppression.test.ts`. The rule passes once the pool's plan is Plus. Leave the `GatewayUserPool` suppression: that pool is machine-to-machine and stays on Essentials.
4. Update this section and the COG8 row, then run `npx cdk diff citadel-backend-<env>` from `backend/`. The `UserPool` must show an in-place update (`[~]`) that changes only the plan and the threat-protection add-on. If it shows a replacement (`[-]` and `[+]`, or `replace`), stop: a replaced user pool deletes its users.

This switch was not tested. Whether Cognito changes the plan in place is unconfirmed; read the `cdk diff` before deploying.

## Support

For issues or questions:
1. Check [INTEGRATIONS.md](INTEGRATIONS.md) for integration setup
2. Review CloudWatch Logs for Lambda errors
3. Check CloudFormation events for deployment issues
4. Verify IAM permissions for deployment user
5. Check AWS service quotas
6. Review [README.md](../README.md) for architecture overview

## Additional Resources

- [INTEGRATIONS.md](INTEGRATIONS.md) - Integration types setup guide
- [backend/README.md](../backend/README.md) - Backend architecture
- [QUICK_START.md](QUICK_START.md) - Quick start guide
- [Codebase-foundation.spec.md](codebase-foundation.spec.md) - Codebase specification
