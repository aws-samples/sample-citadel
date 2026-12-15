# Governance Rollout Runbook — AgentCore Registry

Operational procedure for rolling out registry-backed governance modes in
production, including the permissive → shadow → strict mode flip.

> **Last verified against code:** 2026-12-04 (CIT-575). Every environment
> variable, SSM parameter, mutation, alarm and metric named in this document was
> checked against the source it cites. The file references are re-checked by
> `scripts/verify-doc-claims.js` in CI.
>
> **Earlier drafts** told operators to set a per-Lambda `GOVERNANCE_MODE`
> environment variable or CloudFormation parameter. No code reads it. The mode is
> the SSM parameter `/citadel/governance/enforce/<env>`, changed with the
> `setGovernanceMode` mutation.

<!-- doc-claims: retired GOVERNANCE_MODE -->

## Table of Contents

- [Governance Rollout Runbook — AgentCore Registry](#governance-rollout-runbook--agentcore-registry)
  - [Table of Contents](#table-of-contents)
  - [Prerequisites](#prerequisites)
  - [Where the mode lives and how it changes](#where-the-mode-lives-and-how-it-changes)
  - [Mode Semantics (Decision #6)](#mode-semantics-decision-6)
  - [Decision Context](#decision-context)
  - [Pre-flip Readiness Checklist](#pre-flip-readiness-checklist)
  - [Flip Procedure (Happy Path)](#flip-procedure-happy-path)
  - [Rollback Procedure](#rollback-procedure)
  - [Observability — What To Watch](#observability--what-to-watch)
  - [FAQ / Common Pitfalls](#faq--common-pitfalls)
  - [Go-live checklist for a production-like environment](#go-live-checklist-for-a-production-like-environment)
  - [Supervisor Dispatch Enforcement Mode (SSM-Backed)](#supervisor-dispatch-enforcement-mode-ssm-backed)
  - [Governance Scope: Deployment-Uniform Rules, Per-Organisation Controls](#governance-scope-deployment-uniform-rules-per-organisation-controls)
  - [References](#references)

## Prerequisites

Before any mode flip beyond `permissive` is attempted, confirm the following.
Each item is a hard gate.

- The AgentCore Registry is provisioned by CDK and the governance Lambdas can
  read it (`REGISTRY_ID`; the Python reader is `arbiter/catalog/registry_client.py`).
- The policy tables exist and the arbiter Lambdas carry their names:
  `AUTHORITY_UNITS_TABLE`, `COMPOSITION_CONTRACTS_TABLE`, `CASE_LAW_TABLE` and
  `CONSTITUTIONAL_LAYERS_TABLE`. An unset one is a policy defect: `strict`
  denies every dispatch the other steps would permit, and `GovernancePolicyInvalid`
  counts it in every mode ([GOVERNANCE_POLICY_MODEL.md](GOVERNANCE_POLICY_MODEL.md#7-known-fail-open-behaviours)).
- The mode parameters exist. `/citadel/governance/enforce/<env>` and
  `/citadel/governance/effective_at/<env>` are create-only seeds written by the
  governance stack (`backend/lib/governance-stack.ts`, `backend/lib/create-only-ssm-seed.ts`).
  A missing `enforce` parameter reads as `strict`.
- Alarm delivery is configured. `ALARM_DELIVERY` (see `backend/.env.example`)
  decides whether the alarm topics have a subscriber. Unconfigured, the alarms
  below fire into a topic nobody reads.
- The governance alarms exist and are routed to that topic
  (`backend/lib/arbiter-stack.ts`): `citadel-governance-mode-unresolved-<env>`
  (the mode cannot be read), `citadel-governance-policy-invalid-<env>` (a policy
  row is unusable), `citadel-offfrontier-escalations-<env>` (an agent escalated),
  `citadel-stalled-orchestrations-<env>` and `citadel-supervisor-watchdog-errors-<env>`
  (the supervisor watchdog). Triage for each is in [RUNBOOKS.md](RUNBOOKS.md).

The dashboards named in earlier drafts (`governance-gate-decisions`,
`workload-identity-mismatch-rate`, `registry-sync-failures`) were never
provisioned. The signals this runbook uses instead are the Rollout readiness
page, the metrics in [Observability](#observability--what-to-watch) and the
governance ledger.

## Where the mode lives and how it changes

| Item | Value |
|---|---|
| Mode parameter | SSM `/citadel/governance/enforce/<env>`: `permissive`, `shadow` or `strict` |
| Grandfathering cutoff | SSM `/citadel/governance/effective_at/<env>`: an ISO timestamp, or `__EMPTY__` for none |
| Who reads it | The Python resolver (`arbiter/governance/hierarchy.py`, `_resolve_enforcement_mode`, cache 300 s) and the TypeScript reader (`backend/src/utils/governance-flag.ts`, cache 60 s, `GOVERNANCE_FLAG_CACHE_TTL_SECONDS`). Both fail closed: last known good value, else `strict`, and emit `GovernanceModeUnresolved` |
| How to change it | The `setGovernanceMode` mutation (`backend/src/lambda/governance-ui-resolver.ts`), from **Governance → Rollout** in the UI (`/governance/rollout`). Admin only |
| Per-organisation tightening | `setOrganizationEnforcementMode` ([GOVERNANCE_POLICY_MODEL.md, section 5.3](GOVERNANCE_POLICY_MODEL.md#53-per-organisation-mode)). It can only make an organisation stricter than the deployment |

`setGovernanceMode` checks, in this order: the caller is an admin, the
acknowledgement text matches exactly (`I understand this affects production
governance enforcement`), the target is one of the three modes, and the
transition is allowed. It reads the current mode straight from SSM (not the
cache) and refuses when it cannot read it. Then it writes the parameter, stamps
`effective_at` when the cutoff is still `__EMPTY__` and the target is `shadow`
or `strict`, and emits a `governance.mode.transition` event for the audit trail.
The event and the `effective_at` write are best-effort: once the parameter is
written the call reports success.

Allowed transitions (`validateTransition`, Decisions #6 and #8):

| From → to | Allowed |
|---|---|
| `permissive` → `shadow` | yes |
| `permissive` → `strict` | only when the environment name does not start with `prod` |
| `shadow` → `strict` | yes |
| `shadow` → `permissive` | yes (rollback) |
| `strict` → `permissive` | yes (rollback) |
| `strict` → `shadow` | no |
| same mode | no-op: nothing is written, no event |

**Propagation.** A `governance.mode.transition` event triggers
`backend/src/lambda/governance-mode-refresher.ts`, which sets `MODE_GENERATION`
on the functions listed in `GOVERNANCE_AWARE_FUNCTIONS`
(`backend/lib/arbiter-stack.ts`). Today that list holds only the governance UI
resolver. Every other reader picks the new value up when its cache expires: up to
60 seconds for TypeScript Lambdas and up to 5 minutes for the Python arbiter.
Do not conclude a flip failed before 5 minutes have passed.

**The CLI caveat.** `aws ssm put-parameter --overwrite` on the `enforce`
parameter works, and it skips every check above: no admin check, no
acknowledgement, no transition matrix (it will write `permissive` → `strict` in
production or `strict` → `shadow` without complaint), no `effective_at` stamp, no
audit event and no refresher. A `shadow` or `strict` written this way over an
`__EMPTY__` cutoff grandfathers nobody until `effective_at` is stamped: both
runtimes carry the decision reason `cutoff_missing`, `strict` blocks and
`shadow` records would-block in the Python gates and in the TypeScript project
phase gates C3, C7 and C10 (`ProjectPhaseGateWouldBlock`), and `GovernanceModeUnresolved` fires with
`Reason=cutoff_missing`. **Out-of-band flips: always stamp `effective_at`.**
`setGovernanceMode` does it for you; after a CLI flip run

```bash
aws ssm put-parameter --name /citadel/governance/effective_at/<env> --type String --overwrite \
  --value "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
```

unless the parameter already holds a timestamp you want to keep. Use the CLI only to restore a recorded value after a deploy
(see [RUNBOOKS.md, Mode parameters after a deploy](RUNBOOKS.md#mode-parameters-after-deploy))
or as a break-glass action during an incident, and record why in the incident
ticket.

## Mode Semantics (Decision #6)

| Mode | What it does | Evidence it produces | Rollout stage |
|---|---|---|---|
| `permissive` | Never blocks. The supervisor still evaluates each dispatch and writes its finding (`arbiter/supervisor/index.py`, `governed_process_agent_call`). | Findings in the ledger. No would-block counts. | A new environment; the rollback state |
| `shadow` | Never blocks. Evaluates and records, and counts what `strict` would have refused (`would_<action>` findings, the `*WouldBlock` metrics). | The would-block metrics below | The soak before the `strict` flip |
| `strict` | Enforces the decision: a deny blocks, an escalation blocks and notifies, a policy defect or an unreadable mode fails closed. | The `*Refused` metrics, structured denial results | Production steady state |

The mode changes what happens with a decision, not how it is reached: the
engine runs the same eight steps in every mode (`arbiter/governance/engine.py`).
Components differ in detail (the TypeScript promotion gate records its finding
best-effort in `permissive` and fails the promotion on a failed write in
`shadow` and `strict`); the per-component behaviour is in
[GOVERNANCE_POLICY_MODEL.md](GOVERNANCE_POLICY_MODEL.md).

## Decision Context

Three decisions from the retrofit decision record (see
[References](#references)) shape this runbook.

- **Decisions #6 and #8 — transition matrix and production launch sequence.**
  The matrix above is the one `setGovernanceMode` enforces. In production the
  sequence is `shadow` first, a soak window (default 7 days), then `strict`. A
  direct `permissive` → `strict` flip is refused for any environment whose name
  starts with `prod`. The soak surfaces data-quality problems (missing
  `registryId` attributes on authority units, defective policy rows) before they
  become refusals.
- **Decision #9 — authority-unit key rename.** `AuthorityUnit.appId` is now
  `AuthorityUnit.registryId`. Every authority unit must carry the new key before
  the mode is raised beyond `permissive`: in `strict` a unit without it is
  dropped and grants nothing (`missing_registry`).

## Pre-flip Readiness Checklist

The Rollout page (`getRolloutReadiness`, `backend/src/lambda/governance-ui-resolver.ts`)
computes eleven checks. Eight are read from live data; three (`own-1` to `own-3`)
are attested by an operator with **Mark verified**, which stores the attestation in SSM at
`/citadel/governance/readiness/manual/<env>/<checkId>` with an expiry. Run
through them before flipping to `shadow` and again before `strict`, and record
the result in the change ticket.

| Check | Kind | What it reads or asks |
|---|---|---|
| `data-1` Every active authority unit has a non-null `registryId` | live | Scan of the authority-unit table |
| `data-2` Every `registryId` points to a live registry record | live | Registry lookups. A `DRAFT` record cannot be used for new executions; a `DEPRECATED` record is terminal, so flag it as critical |
| `data-3` Every governance-aware agent and tool has a `registryId` in its record's descriptor | live | Registry records |
| `tel-1` At least 7 days of shadow traffic | live | Age of the oldest `deny` or `escalate` finding in the ledger (30-day look-back) |
| `tel-2` Mismatch rate below 0.5 % over 24 h | live | `deny` plus `escalate` findings divided by all findings in the ledger over the last 24 h. Needs at least 100 findings, else it warns |
| `tel-3` No registry sync failures for 48 h | live | CloudWatch `RegistrySync/SyncFailure`, summed over 48 h |
| `rb-1` The mode parameter exists and holds a valid value | live | SSM `GetParameter` on `/citadel/governance/enforce/<env>`. |
| `rb-2` The `permissive` fallback was exercised within 7 days | live | SSM parameter history of this environment's `enforce` parameter: a transition to `permissive` in the last 7 days passes, so it only passes in an environment whose rollback has been exercised |
| `own-1` On-call runbook updated, escalation verified | attested | You confirm it |
| `own-2` Flip announced at least 48 h ahead | attested | You confirm it |
| `own-3` Change ticket lists rollback criteria | attested | You confirm it |

The same data checks can be run by hand. For `data-1`:

```bash
aws dynamodb scan \
  --table-name "$AUTHORITY_UNITS_TABLE" \
  --filter-expression "attribute_not_exists(registryId) OR registryId = :null" \
  --expression-attribute-values '{":null": {"NULL": true}}' \
  --select COUNT
```

Expected result: `Count: 0`. For `data-2`, sample the registry from the repo root
with the Python client (`list_agent_records` and `get_agent_record` in
`arbiter/catalog/registry_client.py`):

```python
from arbiter.catalog.registry_client import list_agent_records, get_agent_record
import random

registry_id = "<REGISTRY_ID from stack output>"
units = list_agent_records(registry_id)
for u in random.sample(units, min(50, len(units))):
    rec = get_agent_record(registry_id, u["recordId"])
    assert rec is not None, f"missing {u['recordId']}"
    assert rec["status"] != "DEPRECATED", f"deprecated {u['recordId']}"
```

Also confirm, before either flip:

- `GovernancePolicyInvalid` is zero over the last 24 hours. A non-zero count means
  a policy row is unusable and `strict` would drop or refuse it
  ([citadel-governance-policy-invalid](RUNBOOKS.md#citadel-governance-policy-invalid)).
- `GovernanceModeUnresolved` is zero, and the `enforce` parameter reads back what
  you expect.
- The alarm topic delivers: send a test notification and see it arrive.

## Flip Procedure (Happy Path)

Run each step in order and keep the soak windows.

### Step 1 — Pre-flip snapshot

Record the current mode and cutoff, and the would-block and refusal counts of
the last 24 hours, in the change ticket:

```bash
aws ssm get-parameter --name /citadel/governance/enforce/<env> --query Parameter.Value --output text
aws ssm get-parameter --name /citadel/governance/effective_at/<env> --query Parameter.Value --output text
aws cloudwatch get-metric-statistics \
  --namespace "Citadel/Workflows" \
  --metric-name "ApprovalDispatchWouldBlock" \
  --start-time "$(date -u -d '24 hours ago' +%Y-%m-%dT%H:%M:%SZ)" \
  --end-time "$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
  --period 3600 --statistics Sum
```

Repeat the last command for `ApprovalPolicyWouldBlock`,
`TagPolicyWouldBlock` and `ProjectPhaseGateWouldBlock`.

Gate C3 holds a Project until its design assessment is completed. List those
Projects with `npm run report:projects-without-assessment -- --env <env> --region <region>`
(read-only); an architect, project manager or admin completes each on the
Project page, and it cannot be changed afterwards (see
[AGENT_RECORDS.md](AGENT_RECORDS.md#completing-the-assessment-in-the-ui)).

### Step 2 — Flip to `shadow`

Run `setGovernanceMode` with target `shadow` from the Rollout page (or the
mutation) and the acknowledgement text. Read the result: `previousMode`,
`newMode` and `effectiveAt` (the cutoff is stamped now if it was empty).

Within 5 minutes new dispatches are evaluated under `shadow`, and
`ApprovalDispatchEvaluated` is non-zero once real traffic arrives. Zero
evaluations means the gate is not being reached; investigate before continuing.

### Step 3 — Soak window

Soak for at least 7 days (shorter needs a tech-lead sign-off in the change
ticket). Every day read the would-block metrics from Step 1, the Mismatch
heatmap (`/governance/mismatches`) and `GovernancePolicyInvalid`. Each non-zero
would-block count is a request `strict` would have refused: find the caller, then
fix the data or the policy, or accept the refusal.

**Abort condition:** a 24-hour window in which `tel-2` reports a mismatch rate
of 1 % or more. Fix the cause and restart the soak clock. The soak also restarts
after any fix that changes what would be blocked.

### Step 4 — Flip to `strict`

Re-run the readiness checks, then run `setGovernanceMode` with target `strict`.
A warm container sees the new value within 5 minutes. Then watch
`ApprovalDispatchRefused`, the refusal now taking
effect, and the error rate of the callers you identified during the soak.

### Step 5 — Post-flip soak

Keep on-call active for 24 hours and start no unrelated governance deploys in
that window. At 24 hours review the metrics, close the change ticket and stand
down.

## Rollback Procedure

Rollback goes to `permissive`, not `shadow`: `setGovernanceMode` refuses
`strict` → `shadow`, and a rollback-class incident means the evaluation path is
not trusted.

### Trigger conditions

Any of the following triggers a rollback:

- Refusals attributable to the governance gate (`ApprovalDispatchRefused`)
  above the threshold written in the change ticket
  within the first hour of the `strict` flip.
- A SEV-1 or SEV-2 incident that implicates governance-gate behaviour.
- `GovernanceModeUnresolved` or `GovernancePolicyInvalid` firing after the flip:
  the gate is failing closed on something it cannot read.

### Rollback steps

1. **Run `setGovernanceMode` with target `permissive`.** If the call itself is
   unavailable, write the parameter directly (`aws ssm put-parameter --name
   /citadel/governance/enforce/<env> --type String --value permissive --overwrite`)
   and note the [CLI caveat](#where-the-mode-lives-and-how-it-changes).
2. **Confirm the refusals stop.** Allow up to 5 minutes for warm containers, then
   check that `ApprovalDispatchRefused` is flat. The release gate does not follow this parameter: if `ReleaseDispatchRefused` is the refusal, write `shadow` to `/citadel/governance/release-gate/<env>` instead, and if `AuthorityDispatchRefused` is the refusal, write `shadow` to `/citadel/governance/dispatch-authority/<env>`.
   If they are not, the parameter did not land: read it back and escalate.
3. **Capture an incident record** with a timeline, a root-cause hypothesis and a
   link to the change ticket.
4. **Do not re-flip until the root cause is identified and every readiness check
   is re-verified.** A failed flip means a check was wrong or stale.

## Observability — What To Watch

All metrics below are in the `Citadel/Workflows` namespace unless noted
(`arbiter/common/metrics_constants.py`, `backend/src/utils/metrics-constants.ts`).

- **Would-block counters (the soak signal):** `ApprovalDispatchWouldBlock`,
  `ApprovalPolicyWouldBlock`, `TagPolicyWouldBlock`, `ProjectPhaseGateWouldBlock`
  (project phase gates C3/C7/C10; dimensions `Gate`, `Mode`).
- **Evaluation counters (is the gate reached):** `ApprovalDispatchEvaluated`.
- **Refusal counters (the `strict` signal):** `ApprovalDispatchRefused`.
- **Release gate (its own parameter, `/citadel/governance/release-gate/<env>`):**
  `ReleaseDispatchEvaluated`, `ReleaseDispatchWouldBlock` (the soak signal; the
  `citadel-release-dispatch-would-block` alarm sums it) and
  `ReleaseDispatchRefused`. They follow that parameter, not `enforce`.
- **Authority gate (its own parameter, `/citadel/governance/dispatch-authority/<env>`):**
  `AuthorityDispatchEvaluated`, `AuthorityDispatchWouldBlock` (the soak signal)
  and `AuthorityDispatchRefused`. They follow that parameter, not `enforce`.
- **Fail-closed signals:** `GovernanceModeUnresolved` (dimension `Reason`),
  `GovernancePolicyInvalid` (dimensions `Kind`, `Reason`, and a dimension-free
  total).
- **Escalations:** `CitadelGovernance/OffFrontierEscalations`, emitted by the
  `escalate` tool (`arbiter/workerWrapper/tools/escalate.py`) and watched by
  `citadel-offfrontier-escalations-<env>`.
- **Mode refresher:** `Citadel/Governance/Refresher`
  (`backend/src/lambda/governance-mode-refresher.ts`).

A log query for policy defects (CloudWatch Logs Insights on the supervisor and
worker log groups):

```text
fields @timestamp, policy_kind, policy_reason, policy_id
| filter governance_policy_invalid = 1
| stats count() as defects by policy_kind, policy_reason
| sort defects desc
```

The supervisor's findings are in the governance ledger. Read them in the
Governance UI (Ledger and Mismatch pages) rather than from log lines.

Targets to hold the flip to:

- Error rate of the affected callers after the `strict` flip no more than 0.1
  percentage points above the pre-flip baseline.
- `tel-2` mismatch rate below 0.5 % over every 24-hour window of the soak.
- `GovernanceModeUnresolved` and `GovernancePolicyInvalid` at zero.

## FAQ / Common Pitfalls

**Q: I flipped to `strict` and refusals jumped. What is going on?**

A: Look first at policy data. A unit without `registryId` (Decision #9) is
dropped in `strict`, a unit with a malformed scope or expiry is dropped, and an
unset policy table adds a refusal layer. Run the `data-1` check, then read
`GovernancePolicyInvalid` by `Kind` and `Reason`. If it is non-zero, roll back to
`permissive`, fix the rows and restart the shadow soak.

**Q: Shadow mode shows zero evaluations although traffic is flowing.**

A: Check that the mode parameter is what you think it is and that
`ApprovalDispatchEvaluated` counts at all in this environment. The approval gate
is on by default only in production-like environments (see the go-live
checklist); elsewhere it is off unless `APPROVAL_GATE_ENABLED=true`. An
evaluation with no matching policy emits no finding.

**Q: Can I flip with `GovernancePolicyInvalid` above zero?**

A: No. In `strict` every one of those rows is dropped or denies, so the count is
the list of requests you would break.

**Q: How do I roll back one Lambda rather than the environment?**

A: You cannot: the mode is one SSM parameter per environment, read by every
Lambda. A per-organisation override can only tighten the mode, not loosen it, so
it is no rollback either. Roll the environment back to `permissive`.

**Q: Can I skip `shadow` and go from `permissive` to `strict` in a lower
environment?**

A: In an environment whose name does not start with `prod`, yes: the matrix
allows it. In production, no (Decision #8).

**Q: Does the flip affect in-flight dispatches?**

A: The mode is read per dispatch through a cache, so a dispatch that starts
after the cache expires uses the new mode. A dispatch already evaluated is not
re-evaluated.

## Go-live checklist for a production-like environment

A production-like environment is one the shared classifier (`backend/lib/environment-class.ts`, [ADR 0002](adr/0002-shared-environment-classifier.md)) calls production: `staging`, `stage`, `preprod`, `pre-prod`, `prod`, `production`, `prd`, alone or followed by `-`, `_`, `.` or a digit. A name that only starts like one (`product-demo`) fails the synth until `ENVIRONMENT_CLASS=production|development` is set. A fresh deployment of one is governed from the first deploy (CIT-562):

| Control | dev, test and other names | staging, prod |
| --- | --- | --- |
| `/citadel/governance/enforce/<env>` seed (`GovernanceEnforceParam`) | `permissive` | `shadow` |
| `APPROVAL_GATE_ENABLED` on the Supervisor, worker and step runner | `false` | `true` |
| `effective_at` | stamped by the `GovernanceEffectiveAtTrigger` custom resource when the seed is `shadow` or `strict` | same, so a fresh `shadow` seed gets a cutoff on its first deploy |

`shadow` does not block a dispatch. It evaluates every dispatch, writes the finding, and counts what `strict` would have refused. The environment therefore accumulates the evidence the flip to `strict` is judged on from day one, instead of starting in `permissive`. A production-like environment never seeds `strict`: it moves there through `shadow`, as `setGovernanceMode` already enforces for `prod*` (Decision #8).

**Seeding permissive on purpose.** Set `GOVERNANCE_SEED_MODE=permissive` and `GOVERNANCE_PERMISSIVE_ACK_UNTIL=<ISO date>` (or `-c governanceSeedMode=permissive -c governancePermissiveAckUntil=<ISO date>`). Synth fails without the date, with a malformed date, and once the date has passed, so the choice is revisited. A date-only value holds through the end of that UTC day.

**Existing environments.** The seed only matters for a new environment. `/citadel/governance/enforce/<env>` and `/citadel/governance/effective_at/<env>` are create-only seeds (CIT-558): a deploy never overwrites them, so changing the seed value or redeploying does not undo a `strict` flip, and an existing environment moves modes only through `setGovernanceMode`. Changing the seed still re-runs the effective_at trigger, which reads the current mode and stamps the cutoff if the mode is `shadow` or `strict` and no cutoff exists. **First deploy after CIT-558:** the old CloudFormation-managed parameters are deleted in the update's cleanup phase, after the seed found them and skipped. Record both values before that deploy and restore them after it; `deploy.sh` warns and prints the command (see [RUNBOOKS.md, Mode parameters after a deploy](RUNBOOKS.md#mode-parameters-after-deploy)). Until `enforce` is restored the gates read `strict`.

**Not turned on by this change.** `RELEASE_DISPATCH_ENVIRONMENT` is not set by any CDK code, so the release dispatch gate stays a no-op, and `APPROVAL_REQUIRED_TOOLS` is empty, so no tool requires approval until a policy says so. Both are outside what a fresh deployment gets. A parked supervisor orchestration (an `ESCALATE` decision with the gate on) waits for an admin or architect to approve or deny it in Governance, Escalations (CIT-032); the supervisor watchdog (`arbiter/supervisorWatchdog/index.py`, CIT-563) fails one whose approval request has expired, so an undecided wait ends closed.

<a id="go-live-mode-parameters"></a>
### The four mode parameters

A production-like environment has four SSM parameters that hold an enforcement mode, each moved to `strict` by an operator. Three are seeded `shadow`; the release gate is seeded `strict` when the environment name starts with `prod` and `shadow` otherwise. Go-live is not done until all four are decided, so the checklist below covers every row of this table. `deploy.sh` prints one warning per parameter that still reads `shadow` or `permissive` after an `all` or `backend` deploy of a production-like environment; it only reads, and it cannot tell a deliberate `shadow` from a forgotten one, so record the decision in the change ticket.

| Parameter | Seeded value | How to flip to `strict` | Soak evidence to require (in `shadow`) | Alarm that pages | Strict-flip step |
| --- | --- | --- | --- | --- | --- |
| Governance enforce `/citadel/governance/enforce/<env>` | `shadow` | The `setGovernanceMode` mutation with `targetMode: "strict"` and the acknowledgement text (Governance UI, Rollout page). It stamps `effective_at` when that is still `__EMPTY__`. | At least 7 days in `shadow`. The would-block counters `ApprovalDispatchWouldBlock`, `ApprovalPolicyWouldBlock`, `TagPolicyWouldBlock` and `ProjectPhaseGateWouldBlock` explained, `GovernanceModeUnresolved` and `GovernancePolicyInvalid` at 0, `effective_at` an ISO timestamp. | `citadel-governance-mode-unresolved` | Checklist steps 5 to 7 below. Rollback is `strict` to `permissive`. |
| Role gate `/citadel/authz/role-gate/<env>` | `strict` when the environment name starts with `prod`, `shadow` otherwise | `aws ssm put-parameter --name /citadel/authz/role-gate/<env> --type String --value strict --overwrite --region <region>` | `RoleGateDenied` explained for every `Kind` and `Field` over a window with real write traffic (zero in a quiet window proves nothing), and `RoleGateModeUnresolved` at 0. | `citadel-role-gate-mode-unresolved` | [RUNBOOKS.md, Role gate](RUNBOOKS.md#role-gate-strict-flip). A warm container sees it within 5 minutes. Roll back with `--value shadow`. |
| Live membership `/citadel/authz/live-membership/<env>` | `shadow` | `aws ssm put-parameter --name /citadel/authz/live-membership/<env> --type String --value strict --overwrite --region <region>` | `npm run backfill:membership-roles` exits 0 ([runbook](runbooks/membership-role-backfill.md)), `LiveRoleDivergence` is 0 and `LiveAuthzDenied` is explained, both over a window with gated writes, and `LiveMembershipModeUnresolved` is 0. | `citadel-live-membership-mode-unresolved` | [RUNBOOKS.md, Role gate, Live role](RUNBOOKS.md#role-gate-strict-flip). Roll back with `--value shadow`. |
| Release gate `/citadel/governance/release-gate/<env>` | `strict` when the environment name starts with `prod`, `shadow` otherwise | `aws ssm put-parameter --name /citadel/governance/release-gate/<env> --type String --value strict --overwrite --region <region>` | `ReleaseDispatchWouldBlock` by `WorkflowId` explained over a window with real dispatch traffic: every agent that dispatches has a release pointer for its organisation and environment, or the refusal is accepted ([RELEASE_RUNBOOK.md, section 11](RELEASE_RUNBOOK.md#release-gate-mode)); `GovernanceModeUnresolved` at 0. | `citadel-release-dispatch-would-block` (pages while it is not `strict` and a dispatch would have been refused), and `citadel-governance-mode-unresolved` for an unreadable parameter | [RUNBOOKS.md, citadel-release-dispatch-would-block](RUNBOOKS.md#citadel-release-dispatch-would-block). A warm container sees it within 5 minutes. Roll back with `--value shadow`; `strict` to `shadow` is allowed here because the write bypasses `setGovernanceMode`. |

Notes on the table:

- The release gate parameter is independent of `enforce`: the Supervisor and Step Runner release decisions read it and no other gate does, so moving `enforce` to `strict` no longer refuses an agent that has no release pointer. The effective mode is the stricter of the parameter and the dispatching organisation's override. It is not written by `setGovernanceMode` and has no `effective_at` stamp: the cutoff the gate uses is still the shared `effective_at`.
- The two `authz` parameters are independent of each other and of `enforce`. The live-membership parameter chooses which role the role gate judges (the token claim or the membership row) and stages the live check of the shared tenancy primitives (CIT-801: `extractOrgFromEvent` and the project and row gates, so `LiveAuthzDenied` now also counts data reads); the role-gate parameter decides whether a denial is enforced. A live-membership `strict` therefore only refuses a write once the role gate is `strict` too ([GOVERNANCE_POLICY_MODEL.md section 5.5](GOVERNANCE_POLICY_MODEL.md#55-live-role-for-the-role-gate-membership-row)).
- An unreadable parameter does not read the same everywhere. `enforce`, the role gate and the release gate read `strict` (fail closed). Live membership reads `shadow`, so a broken parameter cannot lock every writer out, and the alarm is the only signal that its `strict` stopped applying.
- Writing `enforce` with `aws ssm put-parameter` skips the transition checks and the `effective_at` stamp ([the CLI caveat](#where-the-mode-lives-and-how-it-changes)). Use the mutation.

### The separation-of-duties parameter (CIT-697)

A fifth parameter, `/citadel/governance/separation-of-duties/<env>`, stages the rule that the requester of an execution specification, and the author of a release promoted under strict governance, may not approve it. It is not one of the four go-live rows above: `deploy.sh` does not read it, so no deploy warning reminds the operator that it still reads `shadow`. Seed: `strict` when the environment name starts with `prod`, `shadow` otherwise. Flip: `aws ssm put-parameter --name /citadel/governance/separation-of-duties/<env> --type String --value strict --overwrite --region <region>`. Soak evidence to require before the flip: `SeparationOfDutiesWouldBlock` by `Path` and the `separation_of_duties_would_block` log lines explained over a window with real approvals, every organisation that approves has at least two eligible approvers, and `SeparationOfDutiesModeUnresolved` at 0. Alarm: `citadel-separation-of-duties-would-block`. An unreadable value reads `strict`. Details and the owner step: [APPROVAL_GATING.md](APPROVAL_GATING.md#separation-of-duties-for-execution-specifications-and-strict-release-promotions-cit-697).

### The authority gate parameter (CIT-817)

Another parameter outside the four go-live rows, `/citadel/governance/dispatch-authority/<env>`, stages the step runner's authority gate: the evaluation of the authority graph (case law, authority units, composition contracts, constitutional layers) for each workflow node it dispatches ([GOVERNANCE_POLICY_MODEL.md](GOVERNANCE_POLICY_MODEL.md)). It is a create-only seed in the governance stack (`DispatchAuthorityModeSeed`, `backend/lib/dispatch-authority-mode.ts`), `strict` when the environment name starts with `prod` and `shadow` otherwise, and `deploy.sh` does not read it. Flip: `aws ssm put-parameter --name /citadel/governance/dispatch-authority/<env> --type String --value strict --overwrite --region <region>`. Soak evidence to require before the flip: `AuthorityDispatchWouldBlock` by `WorkflowId` explained over a window with real workflow dispatches (every agent a workflow dispatches is covered by an authority unit, or the refusal is accepted), the findings in the governance ledger read for the same window, and `GovernanceModeUnresolved` at 0. Roll back with `--value shadow`: a strict refusal shows as `AuthorityDispatchRefused`, and a warm container sees the change within 5 minutes. An unreadable or unset parameter reads `strict`. The gate does not follow `enforce`, which is already `strict` in dev.

### Checklist

1. **Before the first deploy.** Set `ALARM_DELIVERY` (a production-like environment refuses to synth without it) and leave `GOVERNANCE_SEED_MODE` and `APPROVAL_GATE_ENABLED` unset.
2. **After the deploy.** Confirm the seed and the cutoff:

   ```bash
   aws ssm get-parameter --name /citadel/governance/enforce/<env> --query Parameter.Value --output text      # shadow
   aws ssm get-parameter --name /citadel/governance/effective_at/<env> --query Parameter.Value --output text # an ISO timestamp, not __EMPTY__
   ```

   `__EMPTY__` means nothing is grandfathered in `shadow` or `strict` (`GovernanceModeUnresolved` fires with `Reason=cutoff_missing`, see [RUNBOOKS.md](RUNBOOKS.md#governance-cutoff-missing)): `strict` would block every project and every agent without a release. Under `shadow` the Python gates (release gate, record-approval) and the TypeScript project phase gates C3, C7 and C10 (`backend/src/lambda/project-resolver.ts`, `runPhaseGate`) record would-block only (`ProjectPhaseGateWouldBlock` for the TypeScript gates), which buries the soak signal. Under `strict` the TypeScript gates reject every project that lacks the artefact. Stamp `effective_at` BEFORE moving `enforce` to `strict`. Find out why the trigger did not run, and stamp the cutoff, before going further.
3. **Confirm the gate is evaluating.** `ApprovalDispatchEvaluated` and, when the release gate is wired, `ReleaseDispatchEvaluated` (which follows the release gate parameter) must be non-zero within the first day of real traffic. Zero means the gate is not being reached.
4. **Confirm nothing is unresolved.** `GovernanceModeUnresolved` and `GovernancePolicyInvalid` stay at zero. A non-zero `GovernancePolicyInvalid` means a policy row is unusable and `strict` would refuse or drop it; fix it first ([citadel-governance-policy-invalid](RUNBOOKS.md#citadel-governance-policy-invalid)).
5. **Soak.** Run at least 7 days in `shadow` (longer needs no sign-off, shorter needs a tech-lead sign-off in the change ticket). Read the would-block counters every day: `ApprovalDispatchWouldBlock`, `ApprovalPolicyWouldBlock`, `TagPolicyWouldBlock` and `ProjectPhaseGateWouldBlock`. Each non-zero day is a request `strict` would have refused. Find the caller, then fix the data or the policy, or accept the refusal. The soak restarts after any fix that changes what would be blocked.
6. **Flip to strict.** For the governance `enforce` parameter, run the `setGovernanceMode` mutation (Governance UI, Rollout page) with target `strict` and the acknowledgement text, or follow [Flipping an environment to strict, and rolling back](#flipping-an-environment-to-strict-and-rolling-back). A warm Lambda container sees the new value within 5 minutes. Then take the role gate and live-membership rows of [the table](#go-live-mode-parameters) through their own soak and flip; they are not covered by this mutation. The same goes for the release gate row: it has its own soak (`ReleaseDispatchWouldBlock`) and its own flip.
7. **Watch for a day.** `ApprovalDispatchRefused` is the refusal now taking effect (`ReleaseDispatchRefused` follows the release gate parameter instead). The rollback is `strict` to `permissive` (`strict` to `shadow` is not allowed); see [Rollback Procedure](#rollback-procedure).
8. **Close out all four modes.** Every row of [the table](#go-live-mode-parameters) is either `strict` or has a written decision to stay in `shadow` in the change ticket. `deploy.sh` keeps printing a warning for each one still in `shadow` or `permissive` after every deploy of a production-like environment, by design.

The TypeScript promotion gate (`environment-release-pointer-resolver.ts`) records its finding in every mode. In `permissive` the write is best-effort and a ledger outage is logged, not raised; in `shadow` and `strict` a failed write stops the promotion.

## Supervisor Dispatch Enforcement Mode (SSM-Backed)

This section documents how the enforcement mode gates agent dispatch inside
the Supervisor Lambda (`arbiter/supervisor/index.py`,
`governed_process_agent_call`). It is the same SSM parameter that the sections
above change with `setGovernanceMode`; this section is the reference for what
the supervisor does with the value it reads. The mode is read from SSM at call
time (through a cache) and is never part of the Lambda configuration.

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
  `invalid_value` | `org_read_error` | `cutoff_missing`). The TypeScript
  reader (`governance-flag.ts`) follows the same rule and emits the same
  metric (`ssm_error` | `invalid_value` | `cutoff_missing`).
  The ArbiterStack `GovernanceModeUnresolvedAlarm`
  (`citadel-governance-mode-unresolved-<env>`) pages on Sum > 0 over 5
  minutes across all five `Reason` values.
- **No-SSM-call condition:** if `ENVIRONMENT` is unset, the SSM lookup is
  skipped entirely (there is no well-formed parameter path to query) and
  `strict` is returned immediately (metric emitted once per cold start).
- **`effective_at`:** a missing parameter (`ParameterNotFound`) or the
  seeded `__EMPTY__` value means no cutoff. Under `permissive` everyone is
  grandfathered. Under `shadow` or `strict` nobody is (decision reason and
  metric `Reason` `cutoff_missing`; stamp `effective_at`, see the CLI
  caveat above). A transport error or invalid timestamp returns the last-known-good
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

Use `setGovernanceMode` (Governance → Rollout, `/governance/rollout`) for every
flip and rollback. It enforces the transition matrix, stamps `effective_at`,
records the audit event and notifies the mode refresher; see
[Where the mode lives and how it changes](#where-the-mode-lives-and-how-it-changes)
for the matrix and for what a direct `aws ssm put-parameter` skips. A rollback
is `strict` to `permissive`; `strict` to `shadow` is refused.

Allow up to 5 minutes (the cache TTL) for already-running containers to pick up
the change. To verify the active behavior:

- Look for the supervisor's own findings written via
  `arbiter/governance/ledger.py` (`write_finding`) for the affected
  workflow/agent. The `decision` field reflects what the engine returned
  regardless of mode.
- In `strict` mode, a blocked dispatch returns a structured result with
  `denied: true` and a `finding_id`/`reason`, or `escalated: true` with the same
  fields for an escalation.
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
- **Read once per agent process:** the constitution gate and the approval
  policy gate read the variable when each is built, before the agent module
  is imported, and keep that value. Agent or tool code that writes the
  variable afterwards changes nothing in that process. To change the bypass
  for a run, set it in the worker environment before the run starts.
- **Explicit limitation:** setting this variable does **not** re-enable
  dispatch when the governance package itself is unavailable. It only
  affects gate 2 (enforcement mode); gate 1 (package availability) is
  refused unconditionally regardless of this variable's value.

## Governance Scope: Deployment-Uniform Rules, Per-Organisation Controls

The policy rows are **deployment-uniform**. AuthorityUnits, CaseLaw,
ConstitutionalLayers and CompositionContracts carry no `orgId`, and the engine
applies one ruleset to every organisation in the deployment
(`arbiter/governance/hierarchy.py` loads the four tables without an
organisation filter). If you need a per-organisation rule in those tables, stop
and escalate: it is an architecture decision that touches the tables and every
governance path.

Four controls are organisation-aware, and they are the supported way to treat
organisations differently:

- **Enforcement-mode override.** `setOrganizationEnforcementMode` can only make
  an organisation stricter than the deployment mode, with its own grandfathering
  cutoff ([GOVERNANCE_POLICY_MODEL.md, section 5.3](GOVERNANCE_POLICY_MODEL.md#53-per-organisation-mode)).
- **Approval policies.** Rows keyed by `orgId` decide which tool calls need a
  human, are pre-approved or are refused
  ([section 9](GOVERNANCE_POLICY_MODEL.md#9-approval-policies-tool-call-gate)).
- **Ledger rows.** Findings and audit rows carry the organisation name, which is
  what the Ledger visibility check compares (`orgId`, CIT-566 for supervisor
  findings).
- **Resource visibility.** Apps, agents, tools, workflows, integrations,
  datastores and executions are organisation-scoped through the Cognito
  `custom:organization` claim ([TENANCY.md](TENANCY.md)).

## References

### In-repo references

- [`docs/AGENT_RECORDS.md`](./AGENT_RECORDS.md) — the authoritative
  AgentCore Registry data model, lifecycle state machine, and adapter
  API contracts.
- [`docs/EVENTBRIDGE_CATALOG.md`](./EVENTBRIDGE_CATALOG.md) — governance
  event contracts (`governance.*` source).
- `arbiter/governance/engine.py` — the deterministic governance engine
  (eight steps; no workload-identity gate).
- `arbiter/governance/hierarchy.py` — loads the policy tables, resolves the
  mode and the grandfathering cutoff.
- `backend/src/lambda/governance-ui-resolver.ts` — `setGovernanceMode`, the
  transition matrix and the readiness checks.
- `arbiter/catalog/registry_client.py` — Python bridge to the AgentCore
  Registry; `get_agent_record`, `get_source_project_id`,
  `list_agent_records`.
- `backend/src/services/registry-service.ts` — TypeScript registry
  service layer used by the shim resolver and other TypeScript Lambdas.

### Decision record

- Decision #6 — Transition matrix between the three modes (with #8), and
  fail-closed behaviour in `strict`.
- Decision #8 — Production launch sequence: shadow first, then strict.
- Decision #9 — `AuthorityUnit.appId` → `AuthorityUnit.registryId`
  rename.
