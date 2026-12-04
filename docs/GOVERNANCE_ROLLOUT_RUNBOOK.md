# Governance Rollout Runbook — AgentCore Registry

Operational procedure for rolling out registry-backed governance modes in
production, including the permissive → shadow → strict mode flip.

> **Applies to:** `feat/ai-governance` ≥ PR 2.
> **Last updated:** 2026-05-08.

## Table of Contents

- [Governance Rollout Runbook — AgentCore Registry](#governance-rollout-runbook--agentcore-registry)
  - [Table of Contents](#table-of-contents)
  - [Prerequisites](#prerequisites)
  - [Mode Semantics (Decision #6)](#mode-semantics-decision-6)
  - [Decision Context](#decision-context)
  - [Pre-flip Readiness Checklist](#pre-flip-readiness-checklist)
    - [Data integrity](#data-integrity)
    - [Telemetry](#telemetry)
    - [Rollback readiness](#rollback-readiness)
    - [Ownership and communication](#ownership-and-communication)
  - [Flip Procedure (Happy Path)](#flip-procedure-happy-path)
    - [Step 1 — Pre-flip snapshot](#step-1--pre-flip-snapshot)
    - [Step 2 — Flip to `shadow`](#step-2--flip-to-shadow)
    - [Step 3 — Soak window](#step-3--soak-window)
    - [Step 4 — Flip to `strict`](#step-4--flip-to-strict)
    - [Step 5 — Post-flip soak](#step-5--post-flip-soak)
  - [Rollback Procedure](#rollback-procedure)
    - [Trigger conditions](#trigger-conditions)
    - [Rollback steps](#rollback-steps)
  - [Observability — What To Watch](#observability--what-to-watch)
    - [Metrics](#metrics)
    - [Log queries](#log-queries)
    - [SLOs](#slos)
  - [FAQ / Common Pitfalls](#faq--common-pitfalls)
  - [Go-live checklist for a production-like environment](#go-live-checklist-for-a-production-like-environment)
  - [References](#references)
    - [In-repo references](#in-repo-references)
    - [Decision record](#decision-record)

## Prerequisites

Before any mode flip beyond `permissive` is attempted, confirm the following
are in place. Each item is a hard gate — do not skip.

- PRs 0 through 4 of the governance retrofit are landed locally or are
  moving through the release train ahead of this procedure. PR 5 (this
  document) is merged.
- The AWS Bedrock AgentCore Registry is provisioned via CDK. The
  registry construct lives in `BackendStack` (PR 2). Confirm the stack
  has deployed cleanly in the target environment and the registry ID is
  available as a stack output.
- Every governance-aware Lambda has the following environment variables
  set, wired through CDK:
  - `REGISTRY_ID` — the AgentCore Registry ID from the stack output.
  - `AUTHORITY_UNITS_TABLE` — the DynamoDB table name for the
    authority-unit store.
  - `GOVERNANCE_MODE` — one of `permissive`, `shadow`, or `strict`.
    Default value for a fresh deploy is `permissive`.
- The Python arbiter reads registry records via
  `arbiter/catalog/registry_client.py` (PR 4). Confirm the module is
  installed in the arbiter Lambda package and that its boto3 dependency
  resolves.
- CloudWatch observability is currently limited to a single governance
  alarm: `citadel-offfrontier-escalations-${env}`, wired to the
  `CitadelGovernance/OffFrontierEscalations` metric emitted from the
  `escalate` tool (`arbiter/workerWrapper/tools/escalate.py`). This
  alarm publishes to the `citadel-governance-escalations-${env}` SNS
  topic. Whether that publish reaches a human depends on the configured
  alarm destination (`ALARM_DELIVERY` — see `backend/.env.example`);
  unconfigured, the topic has no subscriber.

  The gate-decision, workload-identity-mismatch, and registry-sync
  dashboards referenced in earlier drafts of this runbook have **not**
  yet been provisioned. Until the governance gate emits its own
  telemetry (tracked as a PR 4 follow-up), operators must rely on:
  - the structured log queries in [Observability — What To Watch](#observability--what-to-watch);
  - the `OffFrontierEscalationAlarm` signal as a coarse indicator that
    agents are hitting fail-closed paths.

## Mode Semantics (Decision #6)

The governance gate operates in one of three modes. The mode is set per
Lambda via the `GOVERNANCE_MODE` environment variable. Mode changes do not
require a code deploy — update the CloudFormation parameter and redeploy
the Lambda function configuration only.

| Mode         | Gate behaviour                                                                            | Logging                                                                    | Rollout stage                                 |
|--------------|-------------------------------------------------------------------------------------------|----------------------------------------------------------------------------|-----------------------------------------------|
| `permissive` | Gate is bypassed entirely. All requests proceed regardless of workload-identity match.    | No gate decision log; normal request logs only.                            | Initial deploy; rollback parking state.        |
| `shadow`     | Gate evaluates but does not block. Mismatches are logged but the request proceeds.        | `level=WARN` entry to CloudWatch Logs on every mismatch, including the reason. | Validation window before the strict flip.      |
| `strict`     | Gate enforces fail-closed. Mismatches reject the dispatch with a structured error.        | `level=INFO` on ALLOW; `level=WARN` with full context on DENY.             | Production steady state after successful soak. |

The modes share one invariant: the gate position in the engine does not
change with the mode. Only the terminal decision (enforce versus log)
changes. See [Decision Context](#decision-context) for the engine position.

## Decision Context

Three decisions from the retrofit decision record (see
[References](#references)) shape this runbook.

- **Decision #6 — Workload-identity gate position and strictness.** The
  workload-identity gate sits at position 3 in the governance engine,
  evaluated after authority-unit resolution (position 2) and before
  composition contract evaluation (position 4). In `strict` mode the gate
  fails closed on any missing or mismatched identity; in `permissive` and
  `shadow` mode it logs but does not deny.
- **Decision #8 — Production launch sequence.** The production launch
  sequence is `shadow` first (for a minimum soak window; default 7 days),
  then a flip to `strict`. Direct `permissive` → `strict` flips are not
  permitted in production. The soak window exists to surface data-quality
  issues (missing `registryId` attributes on authority units, stale records)
  before they become user-facing rejections.
- **Decision #9 — Authority-unit key rename.** `AuthorityUnit.appId` has
  been renamed to `AuthorityUnit.registryId`. Every authority-unit record
  must be migrated to the new key before `GOVERNANCE_MODE` can be raised
  beyond `permissive`. Cross-reference:
  [migration check](#pre-flip-readiness-checklist).

## Pre-flip Readiness Checklist

Run through every item before setting `GOVERNANCE_MODE` to `shadow`. Run
again before flipping to `strict`. Check off each item in the change
ticket; do not flip on a partial checklist.

### Data integrity

1. **Every active `AuthorityUnit` has a non-null `registryId`.** Scan the
   authority-units table and confirm zero rows with a missing or null
   `registryId` attribute.

   ```bash
   aws dynamodb scan \
     --table-name "$AUTHORITY_UNITS_TABLE" \
     --filter-expression "attribute_not_exists(registryId) OR registryId = :null" \
     --expression-attribute-values '{":null": {"NULL": true}}' \
     --select COUNT
   ```

   Expected result: `Count: 0`. Non-zero rows must be backfilled via the
   PR 1 migration script before proceeding.

2. **Every `registryId` on an authority unit points to a live registry
   record.** Sample a random subset (≥ 50) of authority units, resolve
   each via `GetRegistryRecord`, and confirm the record exists and is
   in a usable state (`APPROVED` or other non-terminal status). A record
   found in `DRAFT` is a registry record that has not yet been submitted
   for approval — this is not itself a readiness failure, but note that
   `DRAFT` records cannot be used for new agent executions (the workload-
   identity gate requires `APPROVED` records). A record found in
   `DEPRECATED` is terminal and unrecoverable — flag it as a critical
   readiness issue, as the authority unit references a record that can
   never be reactivated.

   A dedicated sampling CLI is not yet shipped. Until it lands, use the
   following ad-hoc invocation of the Python registry client:

   ```python
   # Run from the repo root with .venv activated.
   from arbiter.catalog.registry_client import (
       list_agent_records,
       get_agent_record,
   )
   import random

   registry_id = "<REGISTRY_ID from stack output>"
   units = list_agent_records(registry_id)
   sample = random.sample(units, min(50, len(units)))
   for u in sample:
       rec = get_agent_record(registry_id, u["recordId"])
       assert rec is not None, f"missing {u['recordId']}"
       # DEPRECATED is terminal (unrecoverable); flag as critical.
       # DRAFT records exist but are not active; note separately for visibility.
       assert rec["status"] != "DEPRECATED", f"deprecated {u['recordId']}"
   ```

   Record the sample size and failure count in the change ticket.

3. **Every governance-aware agent and tool has a workload-identity
   attribute on its registry record.** The attribute name is `registryId`
   per Decision #9. Listing can be run with `list_agent_records` from the
   Python bridge; see `arbiter/catalog/registry_client.py`.

### Telemetry

4. **`governance-gate-decisions` dashboard shows ≥ 7 days of `shadow` mode
   traffic at a baseline rate.** The dashboard must show non-zero
   evaluations for the full soak window; a flat-line would indicate the
   gate is not being reached.

5. **`workload-identity-mismatch-rate` is below the acceptance threshold
   of 0.5 % over the rolling 24-hour window.** Any single day above 1 %
   during the soak invalidates the window and resets the clock.

6. **`registry-sync-failures` DLQ is empty for ≥ 48 consecutive hours.**
   A non-empty DLQ means registry reads are failing intermittently; flip
   will surface those as user-facing rejections.

### Rollback readiness

7. **`GOVERNANCE_MODE` is controllable via a CloudFormation parameter on
   every governance-aware Lambda.** Confirm via a dry-run stack update
   that changing the parameter rolls only the Lambda configuration, not
   application code.

8. **The `permissive` fallback path has been exercised in a non-prod
   environment within the last 7 days.** A stale fallback path is not a
   rollback path. Include the timestamp and test evidence in the change
   ticket.

### Ownership and communication

9. **On-call runbook entry is updated and the PagerDuty escalation path
   has been verified with a test page.**

10. **The flip is announced to stakeholders at least 48 hours in advance.**
    Include the target mode, the target time window, the expected
    blast radius, and a link to this document. Allow at least one full
    business day for comment.

11. **The change ticket lists the rollback criteria explicitly** — the
    specific metric thresholds that trigger an immediate rollback (see
    [Rollback Procedure](#rollback-procedure)).

## Flip Procedure (Happy Path)

Execute each step in order. Do not skip the soak windows. If any step
produces an unexpected result, abort and consult
[Rollback Procedure](#rollback-procedure).

### Step 1 — Pre-flip snapshot

Take a snapshot of the governance metrics for the 24-hour window
immediately before the flip. The snapshot is the reference point for
anomaly detection during the soak.

Until gate-decision telemetry is shipped, this snapshot is based on the
only governance metric currently emitted — `OffFrontierEscalations` in
the `CitadelGovernance` namespace:

```bash
aws cloudwatch get-metric-statistics \
  --namespace "CitadelGovernance" \
  --metric-name "OffFrontierEscalations" \
  --start-time "$(date -u -v-24H +%Y-%m-%dT%H:%M:%SZ)" \
  --end-time "$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
  --period 3600 \
  --statistics Sum > pre-flip-snapshot-$(date -u +%Y%m%d-%H%M).json
```

Attach the snapshot file to the change ticket. Once PR 4-follow-up
ships `GovernanceGateDecisions{Mode,Outcome}`, extend this command to
also capture the gate-decision baseline.

### Step 2 — Flip to `shadow`

Update the CloudFormation parameter on every governance-aware Lambda to
set `GOVERNANCE_MODE=shadow`. Redeploy the stack. The deploy is
configuration-only — application code is not rebuilt.

Verify within 5 minutes that `shadow` log entries are appearing:

```bash
aws logs filter-log-events \
  --log-group-name "/aws/lambda/<governance-aware-lambda>" \
  --filter-pattern '{ $.governance_mode = "shadow" }' \
  --start-time "$(date -u -v-5M +%s000)"
```

Expected result: a non-zero number of events within the first 5 minutes
after the deploy completes. Zero events within the window means the gate
is not being reached — investigate before proceeding.

### Step 3 — Soak window

Monitor the `workload-identity-mismatch-rate` and
`governance-gate-decisions` dashboards for the soak window. Default
duration: 7 days. Longer is acceptable; shorter requires an explicit
tech-lead sign-off recorded in the change ticket.

**Abort condition:** any single 24-hour window during the soak where the
mismatch rate exceeds 1 %. If the abort condition fires, do not flip to
`strict`. Investigate the root cause, fix the underlying data or config
issue, and restart the soak clock.

Record daily mismatch rates in the change ticket. The soak is complete
when every day's rate is below 0.5 % and the DLQ remained empty.

### Step 4 — Flip to `strict`

Update the CloudFormation parameter to set `GOVERNANCE_MODE=strict`.
Redeploy the stack. Configuration-only deploy; no code change.

Confirm strict decisions are appearing:

```bash
aws logs filter-log-events \
  --log-group-name "/aws/lambda/<governance-aware-lambda>" \
  --filter-pattern '{ $.governance_mode = "strict" && $.decision = "DENY" }' \
  --start-time "$(date -u -v-10M +%s000)"
```

Watch the `/dispatch` endpoint error rate for the next 60 minutes. A
small uptick (< 0.1 % above baseline) is expected and reflects the
previously-shadowed mismatches now being enforced. A larger increase
triggers [Rollback Procedure](#rollback-procedure).

### Step 5 — Post-flip soak

Keep on-call active for the first 24 hours after the strict flip. Do not
start unrelated deploys to governance-aware Lambdas during this window.
Keep the rollback path warm: the CloudFormation parameter update to
revert to `permissive` must be executable on the first try without a
stack lock.

At 24 hours, review the dashboards, close the change ticket, and stand
down on-call.

## Rollback Procedure

The rollback procedure is the counter-action to Step 4 of the flip. It
reverts to `permissive` — not `shadow` — because a rollback-class incident
means we do not trust the evaluation path.

### Trigger conditions

Any of the following triggers an immediate rollback:

- Dispatch rejection rate attributable to the governance gate exceeds 1 %
  within the first hour of the strict flip.
- Dispatch rejection rate sustained above 0.5 % for longer than 30
  minutes at any point after the strict flip.
- A critical (SEV-1 or SEV-2) production incident is opened that
  implicates governance-gate behaviour in the impact chain.
- The registry-sync DLQ begins filling and the rate of fill exceeds
  10 messages per minute.

### Rollback steps

1. **Set `GOVERNANCE_MODE=permissive` via CloudFormation parameter.**
   Apply the parameter update across every governance-aware Lambda in the
   affected environment. Use the same parameter-only deploy mechanism as
   the flip. Do not edit Lambda function code directly.

2. **Confirm gate telemetry drops to zero rejections within 2 minutes.**
   Watch the `governance-gate-decisions` dashboard for the `strict /
   DENY` series to flatline. If rejections persist beyond 2 minutes, the
   parameter update did not land — retry the deploy and escalate through
   the on-call chain.

3. **Capture an incident record.** File a SEV-ranked incident ticket
   with a timeline, root-cause hypothesis, and link to the change ticket
   that initiated the flip.

4. **Do not attempt to re-flip until root cause is identified and every
   readiness checklist item is re-verified.** A failed flip is evidence
   that some readiness item was incorrect or stale.

## Observability — What To Watch

### Metrics

Current state (as of PR 4): only one governance metric is emitted.

- `CitadelGovernance/OffFrontierEscalations` — emitted once per
  invocation of the `escalate` tool in
  `arbiter/workerWrapper/tools/escalate.py`, dimensioned by
  `ProjectId`. Watched by the `citadel-offfrontier-escalations-${env}`
  alarm in `backend/lib/arbiter-stack.ts`.

Planned (not yet shipped — tracked as PR 4 follow-up):

- `GovernanceGateDecisions{Mode, Outcome}` — count of gate evaluations,
  to be dimensioned by `Mode` (`permissive` / `shadow` / `strict`) and
  `Outcome` (`ALLOW` / `DENY` / `WARN`). Will be the primary rate
  metric once shipped.
- `WorkloadIdentityMismatchRate` — rolling percentage of evaluations
  with a mismatched or missing workload-identity attribute.
- `RegistrySyncDLQDepth` — depth of the DLQ for registry-sync failures.

Until the planned metrics ship, operators must substitute the log
queries below for rate and data-quality monitoring.

### Log queries

Paste-ready CloudWatch Logs Insights queries for the three most useful
investigation paths during a flip.

**Shadow-mode mismatches (reason breakdown).**

```text
fields @timestamp, reason, registryId, agentId
| filter governance_mode = "shadow" and decision = "WARN"
| stats count() as mismatches by reason
| sort mismatches desc
| limit 20
```

**Strict-mode rejection traces (correlation-id grouped).**

```text
fields @timestamp, correlationId, reason, registryId, agentId
| filter governance_mode = "strict" and decision = "DENY"
| sort @timestamp desc
| limit 100
```

**Authority-unit lookup failures.**

```text
fields @timestamp, registryId, errorType, errorMessage
| filter event = "authority_unit_lookup_failed"
| stats count() as failures by errorType
| sort failures desc
```

### SLOs

- Post-strict-flip dispatch success rate ≥ 99.5 % over a rolling 7-day
  window, measured at the `/dispatch` endpoint.
- Shadow-mode mismatch rate < 0.5 % over a rolling 24-hour window for
  the duration of the soak.
- Registry-sync DLQ depth = 0 for ≥ 48 hours before any mode flip.

## FAQ / Common Pitfalls

**Q: I flipped to `strict` and the dispatch rejection rate jumped above
10 %. What is going on?**

A: Almost always a stale authority unit missing the `registryId`
attribute. Decision #9 renamed `AuthorityUnit.appId` to
`AuthorityUnit.registryId`, and any authority unit that was not migrated
will fail the gate in strict mode. Run item 1 of the
[readiness checklist](#pre-flip-readiness-checklist) — the
`attribute_not_exists(registryId)` scan. If it returns non-zero rows,
roll back to `permissive`, backfill the attribute via the PR 1 migration
script, and restart the shadow soak.

**Q: Shadow mode shows zero evaluations even though traffic is flowing.**

A: Confirm the gate is at position 3 in `arbiter/governance/engine.py`.
A branch that predates PR 2 may still have the gate at position 1, in
which case an earlier gate rejects the request before the workload-
identity gate is reached. Walk the engine position list in the source
and confirm ordering against Decision #6.

**Q: The registry-sync DLQ filled up during the soak. Can I continue to
flip?**

A: No. DLQ growth is a separate incident and must be resolved per the
registry-sync runbook before any further flip. Stay in `shadow` while
the DLQ is drained. Do not flip `strict` with a non-empty DLQ — any
sync lag will manifest as a fail-closed rejection.

**Q: How do I roll back a single Lambda rather than the whole
environment?**

A: Use a per-Lambda CloudFormation parameter override. Each governance-
aware Lambda carries its own `GOVERNANCE_MODE` parameter; changing the
value for one Lambda affects only that function. Do not edit the
function code directly — parameter overrides are the supported rollback
path and preserve the audit trail.

**Q: Can I skip `shadow` and go straight from `permissive` to `strict` in
a lower environment?**

A: In dev and staging, yes, at the operator's discretion. In production,
no — Decision #8 mandates the shadow-first sequence for every production
flip.

**Q: Does the flip affect in-flight dispatches?**

A: The mode is read per-invocation, so a flip affects any dispatch that
begins after the configuration change lands. In-flight dispatches
complete under their original mode. There is no drain window required.

## Go-live checklist for a production-like environment

A production-like environment is `staging`, `stage`, `preprod`, or any name that starts with `prod` or `prd`. A fresh deployment of one is governed from the first deploy (CIT-562):

| Control | dev, test and other names | staging, prod |
| --- | --- | --- |
| `/citadel/governance/enforce/<env>` seed (`GovernanceEnforceParam`) | `permissive` | `shadow` |
| `APPROVAL_GATE_ENABLED` on the Supervisor, worker and step runner | `false` | `true` |
| `effective_at` | stamped by the `GovernanceEffectiveAtTrigger` custom resource when the seed is `shadow` or `strict` | same, so a fresh `shadow` seed gets a cutoff on its first deploy |

`shadow` does not block a dispatch. It evaluates every dispatch, writes the finding, and counts what `strict` would have refused. The environment therefore accumulates the evidence the flip to `strict` is judged on from day one, instead of starting in `permissive`. A production-like environment never seeds `strict`: it moves there through `shadow`, as `setGovernanceMode` already enforces for `prod*` (Decision #8).

**Seeding permissive on purpose.** Set `GOVERNANCE_SEED_MODE=permissive` and `GOVERNANCE_PERMISSIVE_ACK_UNTIL=<ISO date>` (or `-c governanceSeedMode=permissive -c governancePermissiveAckUntil=<ISO date>`). Synth fails without the date, with a malformed date, and once the date has passed, so the choice is revisited. A date-only value holds through the end of that UTC day.

**Existing environments.** The seed only matters for a new environment. `/citadel/governance/enforce/<env>` and `/citadel/governance/effective_at/<env>` are create-only seeds (CIT-558): a deploy never overwrites them, so changing the seed value or redeploying does not undo a `strict` flip, and an existing environment moves modes only through `setGovernanceMode`. Changing the seed still re-runs the effective_at trigger, which reads the current mode and stamps the cutoff if the mode is `shadow` or `strict` and no cutoff exists. **First deploy after CIT-558:** the old CloudFormation-managed parameters are deleted in the update's cleanup phase, after the seed found them and skipped. Record both values before that deploy and restore them after it; `deploy.sh` warns and prints the command (see [RUNBOOKS.md, Mode parameters after a deploy](RUNBOOKS.md#mode-parameters-after-deploy)). Until `enforce` is restored the gates read `strict`.

**Not turned on by this change.** `RELEASE_DISPATCH_ENVIRONMENT` is not set by any CDK code, so the release dispatch gate stays a no-op, and `APPROVAL_REQUIRED_TOOLS` is empty, so no tool requires approval until a policy says so. Both are outside what a fresh deployment gets. A parked supervisor orchestration (an `ESCALATE` decision with the gate on) has no resume path and no expiry yet; that is CIT-032 and CIT-563.

### Checklist

1. **Before the first deploy.** Set `ALARM_DELIVERY` (a production-like environment refuses to synth without it) and leave `GOVERNANCE_SEED_MODE` and `APPROVAL_GATE_ENABLED` unset.
2. **After the deploy.** Confirm the seed and the cutoff:

   ```bash
   aws ssm get-parameter --name /citadel/governance/enforce/<env> --query Parameter.Value --output text      # shadow
   aws ssm get-parameter --name /citadel/governance/effective_at/<env> --query Parameter.Value --output text # an ISO timestamp, not __EMPTY__
   ```

   `__EMPTY__` means every project is grandfathered and no new gate applies to it. Find out why the trigger did not run before going further.
3. **Confirm the gate is evaluating.** `ApprovalDispatchEvaluated` and, when the release gate is wired, `ReleaseDispatchEvaluated` must be non-zero within the first day of real traffic. Zero means the gate is not being reached.
4. **Confirm nothing is unresolved.** `GovernanceModeUnresolved` and `GovernancePolicyInvalid` stay at zero. A non-zero `GovernancePolicyInvalid` means a policy row is unusable and `strict` would refuse or drop it; fix it first ([citadel-governance-policy-invalid](RUNBOOKS.md#citadel-governance-policy-invalid)).
5. **Soak.** Run at least 7 days in `shadow` (longer needs no sign-off, shorter needs a tech-lead sign-off in the change ticket). Read the would-block counters every day: `ApprovalDispatchWouldBlock`, `ReleaseDispatchWouldBlock` (when wired), `ApprovalPolicyWouldBlock` and `TagPolicyWouldBlock`. Each non-zero day is a request `strict` would have refused. Find the caller, then fix the data or the policy, or accept the refusal. The soak restarts after any fix that changes what would be blocked.
6. **Flip to strict.** Run the `setGovernanceMode` mutation (Governance UI, Rollout page) with target `strict` and the acknowledgement text, or follow [Flipping an environment to strict, and rolling back](#flipping-an-environment-to-strict-and-rolling-back). A warm Lambda container sees the new value within 5 minutes.
7. **Watch for a day.** `ApprovalDispatchRefused` and `ReleaseDispatchRefused` are the refusals now taking effect. The rollback is `strict` to `permissive` (`strict` to `shadow` is not allowed); see [Rollback Procedure](#rollback-procedure).

The TypeScript promotion gate (`environment-release-pointer-resolver.ts`) records its finding in every mode. In `permissive` the write is best-effort and a ledger outage is logged, not raised; in `shadow` and `strict` a failed write stops the promotion.

## Supervisor Dispatch Enforcement Mode (SSM-Backed)

This section documents the enforcement-mode control that gates agent
dispatch inside the Supervisor Lambda (`arbiter/supervisor/index.py`,
`governed_process_agent_call`). It is a separate control surface from the
`GOVERNANCE_MODE` environment variable described above: the dispatch mode
is read from SSM at call time, not baked into Lambda configuration, and
governs the supervisor's own dispatch decision rather than the workload-
identity gate.

### Where the mode comes from

The mode is resolved by `arbiter/governance/hierarchy.py`
(`_resolve_enforcement_mode`) from the SSM parameter:

```text
/citadel/governance/enforce/{ENVIRONMENT}
```

where `{ENVIRONMENT}` is the value of the Lambda's `ENVIRONMENT` env var
(e.g. `dev`, `staging`, `prod`). The same path convention is shared by the
TypeScript reader in `backend/src/utils/governance-flag.ts`, which also
reads a companion `/citadel/governance/effective_at/{env}` timestamp, which
the Python resolver also reads (see `effective_at` below).

- **Allowed values:** `permissive`, `shadow`, `strict`.
- **Fail-closed default:** `strict`. The Python resolver never falls back
  to a weaker mode. If the SSM call raises (permissions, throttling,
  network) or the value is outside the three literals, it returns the
  container's last-known-good value when one exists, otherwise `strict`.
  The failure is not cached for the full TTL: the read is retried after
  30 seconds. Each unresolved read logs a WARNING and emits the
  `GovernanceModeUnresolved` metric (namespace `Citadel/Workflows`,
  dimension `Reason` = `environment_unset` | `ssm_error` |
  `invalid_value`). The TypeScript reader (`governance-flag.ts`) follows
  the same rule and emits the same metric (`ssm_error` | `invalid_value`).
  The ArbiterStack `GovernanceModeUnresolvedAlarm`
  (`citadel-governance-mode-unresolved-<env>`) pages on Sum > 0 over 5
  minutes across all three `Reason` values.
- **No-SSM-call condition:** if `ENVIRONMENT` is unset, the SSM lookup is
  skipped entirely (there is no well-formed parameter path to query) and
  `strict` is returned immediately (metric emitted once per cold start).
- **`effective_at`:** a missing parameter (`ParameterNotFound`) or the
  seeded `__EMPTY__` value means no cutoff (everyone grandfathered). A
  transport error or invalid timestamp returns the last-known-good
  cutoff, or, with none, an "unresolved" sentinel that is treated as not
  grandfathered.
- **Cache TTL:** 300 seconds, cached in-process per environment name.
  **Operational implication:** after a `put-parameter` flip, an
  already-warm Lambda container can take up to 5 minutes to observe the
  new value; cold containers pick it up immediately. Do not expect an
  instantaneous flip — wait out the TTL window before concluding a flip
  failed to take effect.

### What each mode does at dispatch

Evaluated in `governed_process_agent_call` after the governance package
availability check (see below):

- **`permissive`** and **`shadow`** — identical dispatch behavior: the
  request is evaluated against the governance engine, the finding is
  written to the ledger, and dispatch **always proceeds** regardless of
  the decision (PERMIT/DENY/ESCALATE/HALT are all non-blocking). This is
  evaluate + record + proceed, not a bypass — the evaluation and ledger
  write still happen on every call.
- **`strict`** — enforces the decision: `PERMIT` proceeds to dispatch;
  `DENY` blocks and returns a structured denial; `ESCALATE`/`HALT`
  publish an SNS notification (when `ESCALATION_TOPIC_ARN` is set) and
  then block.

### Flipping an environment to `strict`, and rolling back

```bash
# Flip to strict
aws ssm put-parameter \
  --name "/citadel/governance/enforce/prod" \
  --value "strict" \
  --type String \
  --overwrite

# Roll back to shadow
aws ssm put-parameter \
  --name "/citadel/governance/enforce/prod" \
  --value "shadow" \
  --type String \
  --overwrite
```

Allow up to 5 minutes (the cache TTL) for already-running containers to
pick up the change. To verify the active behavior:

- Look for the supervisor's own findings written via
  `arbiter/governance/ledger.py` (`write_finding`) for the affected
  workflow/agent — the `decision` field reflects what the engine returned
  regardless of mode.
- In `strict` mode, a blocked dispatch returns a structured result with
  `denied: true` and a `finding_id`/`reason`, or `escalated: true` with
  the same fields for ESCALATE/HALT.
- Escalations in `strict` mode also appear as SNS publishes to
  `ESCALATION_TOPIC_ARN`, logged with the finding's `finding_id`.

### Fail-closed guarantees

- **Missing governance package, any mode:** if `arbiter/governance/`
  cannot be imported at Lambda cold start (`_GOVERNANCE_AVAILABLE` is
  `False`), every dispatch is refused unconditionally — with a structured
  `denied: true, reason: 'governance_package_unavailable'` result and an
  error-level log — before the enforcement mode or
  `ARBITER_GOVERNANCE_BYPASS` are even consulted. There is no code path
  from "package unavailable" to `process_agent_call`.
- **CI bundle guarantee:** `backend/scripts/verify-supervisor-bundle.sh`
  runs against the `cdk synth` output and fails the build (exit code 2)
  if the bundled SupervisorAgent Lambda asset is missing
  `governance/__init__.py`, `governance/hierarchy.py`,
  `common/__init__.py`, or `common/region.py` alongside
  `supervisor/index.py`. This is the check that prevents shipping an
  artifact that would trigger the fail-closed refusal above in
  production.
- **Ledger write failure, every mode:** `write_finding` is called
  unconditionally before the mode branch. Any exception it raises
  propagates and halts dispatch — this applies in `permissive` and
  `shadow` exactly as it does in `strict`; there is no mode in which a
  ledger write failure is swallowed.

### Emergency override: `ARBITER_GOVERNANCE_BYPASS`

- **Default:** unset (falsy). Any value other than the literal string
  `'true'` has no effect.
- **Effect when `'true'`:** forces shadow-style dispatch (evaluate +
  record + proceed) even when the resolved persisted mode is `strict`.
- **Incident-use-only guidance:** this is an emergency escape hatch for a
  human operator during an incident, not a default deployment posture.
  Time-box the change, record in the incident ticket why it was set and
  by whom, and unset it (restoring normal `strict` enforcement) as soon
  as the incident is resolved.
- **Explicit limitation:** setting this variable does **not** re-enable
  dispatch when the governance package itself is unavailable. It only
  affects gate 2 (enforcement mode); gate 1 (package availability) is
  refused unconditionally regardless of this variable's value.

## Governance Scope: Org-Uniform

The governance framework in this system is **organization-uniform**. AuthorityUnits, CaseLaw, ConstitutionalLayers, ProgramReviews, and the GovernanceLedger apply a single ruleset across every organization in the deployment. There is no schema field, resolver logic, or storage dimension that carries an orgId on governance entities.

Organization scoping applies to **resource visibility** (apps, agents, tools, workflows, integrations, datastores, executions) and to the user-org binding itself (Cognito `custom:organization` attribute). It does not apply to the governance evaluation logic.

If you find yourself wanting a per-org governance rule, stop and escalate — this is an architecture decision that requires additions to AuthorityUnit and related tables plus resolver-level scoping across every governance path. Do not add an ad-hoc check inline.

## References

### In-repo references

- [`docs/AGENT_RECORDS.md`](./AGENT_RECORDS.md) — the authoritative
  AgentCore Registry data model, lifecycle state machine, and adapter
  API contracts.
- [`docs/EVENTBRIDGE_CATALOG.md`](./EVENTBRIDGE_CATALOG.md) — governance
  event contracts (`governance.*` source).
- `arbiter/governance/engine.py` — governance engine; the workload-
  identity gate is at position 3.
- `arbiter/catalog/registry_client.py` — Python bridge to the AgentCore
  Registry; `get_agent_record`, `get_source_project_id`,
  `list_agent_records`.
- `backend/src/services/registry-service.ts` — TypeScript registry
  service layer used by the shim resolver and other TypeScript Lambdas.

### Decision record

- Decision #6 — Workload-identity gate at engine position 3, fail-closed
  in strict mode, warn-only in permissive and shadow.
- Decision #8 — Production launch sequence: shadow first, then strict.
- Decision #9 — `AuthorityUnit.appId` → `AuthorityUnit.registryId`
  rename.
