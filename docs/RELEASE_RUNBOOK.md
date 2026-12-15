# Release Promotion Runbook

> **Last verified against code:** 2026-12-09. Sections 16 and 17 (canary and auto-rollback) were re-read against the code in CIT-575; sections 11 and 19 (the seeded system agents) were re-read in CIT-744; the other sections were verified for file references only, which `scripts/verify-doc-claims.js` checks in CI.

How an agent release moves through environments (dev → staging → prod) in
Citadel, who may do it, what gates it, and how to answer "what ran in prod
on date D". Sibling to [GOVERNANCE_ROLLOUT_RUNBOOK.md](GOVERNANCE_ROLLOUT_RUNBOOK.md).

> **Name mapping.** The product concept "promoteRelease" is implemented by
> the GraphQL mutation **`promoteEnvironmentReleasePointer`**. There is no
> second `promoteRelease` mutation — a duplicate promote path would be a
> security/consistency hazard. All gating hangs off this one mutation.

## 1. Overview & lifecycle

A release is **cut once** and **promoted many times**:

1. **Cut** — `cutAgentRelease` produces an immutable, content-addressed
   `AgentRelease` (`releaseId = sha256(constituents)`, `release-store.ts`).
   The bytes never change afterward.
2. **Promote** — `promoteEnvironmentReleasePointer` moves a per-environment
   *pointer* (`EnvironmentReleasePointersTable`) to reference that release.
   Promotion **never re-cuts or rebuilds** — the same immutable `releaseId`
   moves across DEV → STAGING → PROD. (Acceptance A1 is satisfied by
   construction.)

The pointer is a **mutable cursor**; the release it points at is immutable.

## 2. Roles / RBAC

| Action | Permission |
|---|---|
| Cut a release | `release:cut` |
| Promote a release (move a pointer) | `release:promote` |
| Start / reweight / abort a canary | `release:canary` |
| Promote a canary to 100% | `release:canary` **and** `release:promote` |
| Author promotion policy | `admin` (platform-wide) |

The caller's org is derived from the `custom:organization` claim, never
from input. A release belonging to another org can never be pointed at
(`SecurityError`).

## 3. Cutting a release (prerequisite)

Use `cutAgentRelease`. A release bundles the agent config, prompt
versions, exec-spec, model/tool snapshots, policy snapshot, and eval
evidence. Only a successfully-cut release can be promoted.

The registry record named by `registryRecordId` must be the released
agent's own record: `cutAgentRelease` refuses the cut unless the loaded
record's `recordId` equals `agentTargetId`, so the release can only snapshot
the approved record of the agent it releases. The refusal comes after the
organisation refusals and names no id. A name-keyed target (an
`agentTargetId` that is an agent name, not a registry `recordId`) cannot be
cut until it is keyed by `recordId`.

The execution spec named by `execSpecId` must belong to the agent's project
when the agent has one: the spec's `projectId` must equal `sourceProjectId` in
the agent's descriptor (CIT-662). An agent whose descriptor names no project
is not bound to one. An agent fabricated through intake carries the intake
session id as `sourceProjectId`. When that session is linked to a project with
a different id, a cut against that project's spec is refused; mapping the
session to its linked project is an open follow-up. An agent fabricated by the
Supervisor inside an orchestration carries the orchestration id, a new uuid
that names no project, so every cut of it is refused; the same follow-up covers
it. The refusal comes after the
organisation refusals and names no id. Promotion, `startCanary` and `promoteCanary` run the same record
and project checks again on the release they make live, so a release cut
before these rules existed cannot be promoted unless it satisfies them. See
[AGENT_RECORDS.md](AGENT_RECORDS.md#release-cuts-and-promotion-cit-639-cit-662).

The eval run named by `evalRunId` must have started at or after the registry
record's last change (`updatedAt`, CIT-766). A run that started earlier
evaluated older content, so the cut is refused with a message that names no id.
A record with no `updatedAt`, or a run with no readable start time, is refused
too. After an edit, start a new run with a new `idempotencyKey` or
`agentTargetVersion`: a repeat of the same start returns the old run. The check
runs before the release is stored and before the suite is frozen, so a refused
cut writes nothing. At promotion, the gate also refuses (`EVIDENCE_NOT_FRESH`,
shown in the finding's `reasons`) a candidate that pins the same eval run as the
environment's current release while its agent config digest differs; a re-cut
of unchanged content (equal digest) is not affected. That second check covers
releases cut before the cut-time rule; it does not look at older releases that
are not the current baseline.

## 4. Promotion ladder (G1 — adjacency)

Promotion is **strictly adjacent**: DEV → STAGING → PROD, one hop at a
time, via a separate `promoteEnvironmentReleasePointer` call per hop.

- **DEV** is the ladder entry — promotion into DEV is unconstrained.
- **STAGING** requires DEV's **current** pointer to reference the exact
  release being promoted.
- **PROD** requires STAGING's **current** pointer to reference it.

The invariant is the **predecessor's CURRENT pointer**, not "was ever
there": *what is running in staging now is what gets promoted to prod.*
Trying to promote a release that has since been **superseded** in the
lower environment fails with `PromotionLadderError` — that scenario is a
**rollback**, a distinct operation not performed by this mutation (§12).

## 5. Promotion policy — per-org / per-agent / per-env thresholds (G2)

Admins author a `PromotionPolicyConfig` (`setPromotionPolicy`, `admin` or
`org-admin` of the caller's own organisation)
that sets the quality **floor** every promotion is gated against.
Resolution precedence (low → high, field-by-field merge):

```
DEFAULT_PROMOTION_POLICY
  ← policy (org-wide)
  ← perAgentPolicyOverrides[agentTargetId]
  ← perEnvironmentPolicyOverrides[environment]     (most authoritative)
```

An unreadable/malformed policy **fails closed** (never silently falls
back to defaults).

### prod ≥ staging monotonicity

The policy ladder must get **stricter** going up, per field/direction:

| Field | Direction going up the ladder |
|---|---|
| `taskSuccessMin`, `policyComplianceMin`, `minSampleCount` | floors **rise** (≥) |
| `latencyP95TargetMs`, `avgCostBudgetUsd`, `maxEvidenceAgeDays` | ceilings **tighten** (≤) |
| `requiredGateClasses` | **superset** (⊇) |
| `allowNoBaselineOnAbsoluteFloors` | prod **no looser** than staging |

Enforced at **two** points:

1. **Write-time** (`setPromotionPolicy`) — a non-monotonic authored
   ladder is rejected with a `ValidationError` before persisting (catches
   the common misconfig early).
2. **Gate-time (authoritative, fail-closed)** — at promotion, the target
   env's fully-resolved policy is compared against the immediately-lower
   env's for the same (org, agent). A violation becomes a synthetic gate
   FAIL, which strict mode blocks. This sees per-agent overrides that
   could create an inversion after the write-time check.

## 6. Enforcement modes per environment

Mode comes from SSM `/citadel/governance/enforce/{env}`:

- **permissive** — evaluate + telemetry only, never block, no finding.
- **shadow** — evaluate, **record** a finding, do not block.
- **strict** — evaluate, record, **block** on a FAIL verdict.

Modes progress permissive → shadow → strict, per environment, mirroring
the governance rollout runbook. When the mode cannot be read, the reader
uses the last known good value and otherwise **strict** (fail closed;
`backend/src/utils/governance-flag.ts`, the same rule as the Python reader
`arbiter/governance/hierarchy.py`).

This mode governs the **promotion** gate. The arbiter's **dispatch** gate has
its own mode parameter, described in [section 11](#release-gate-mode).

## 7. Interim human approval (strict)

In **strict** mode a promotion also requires an explicit
`approval: { approved: true }` on the mutation input
(`ReleaseApprovalRequiredError` otherwise). `approved: false` records a
denial finding and refuses. `decidedBy` is server-derived from the
caller's identity, never from input. In shadow, a supplied approval is
recorded but not required; in permissive it is ignored.

## 8. Reading history — "what ran in PROD on date D" (G6)

Every pointer move appends an **atomic** row to
`EnvironmentReleasePointerHistoryTable` (written in the SAME
`TransactWriteItems` as the pointer move, so history is gap-free). Query:

```graphql
query {
  environmentReleasePointerHistory(
    agentTargetId: "agent-123"
    environment: PROD
    until: "2026-06-01T00:00:00.000Z"   # date D (optional)
  ) {
    releaseId
    promotedAt
    promotedBy
    version
  }
}
```

Rows are returned oldest → newest, bounded to `promotedAt <= until`. The
release running **at date D** is the **last** row (greatest
`promotedAt`/`version`) in the result.

## 9. Audit trail

Every promotion produces, durably:

- a **governance ledger finding** (`release-promotion`,
  `release-promotion-approval`) with the deciding `traceId` (fail-closed
  in shadow and strict). Each row is write-once, keyed on the org, agent,
  environment, release and decision plus the environment pointer's version
  at the time of the decision and the decider
  (`backend/src/lambda/utils/release-finding-key.ts`). A retry of one
  attempt writes the same id and dedupes. A later promotion of the same
  release, after the pointer moved, or another approver writes its own
  row, so the ledger names who approved each promotion. Rows written
  before this keying have ids without the version and the decider and are
  not rewritten;
- an **atomic history row** (§8);
- a best-effort **`citadel.*` event** `release.pointer.moved` (§10).

## 10. `release.pointer.moved` event (G5)

After a successful move, a best-effort `release.pointer.moved` event is
published to the shared bus (`Source: citadel.backend`), carrying
`{orgId, agentTargetId, environment, releaseId, previousReleaseId,
version, promotedBy, promotedAt}` plus trace context. It is **post-commit
and never blocking**: the move is already durably audited by the history
row + ledger finding, so a transient EventBridge failure is logged and
swallowed rather than aborting an already-committed move. Consumers:
governance graph snapshot, dashboards. See
[EVENTBRIDGE_CATALOG.md](EVENTBRIDGE_CATALOG.md).

## 11. Arbiter env-scoped dispatch (G3)

Each environment's Supervisor and Step Runner Lambdas read
`RELEASE_DISPATCH_ENVIRONMENT` (the feature switch, uppercased —
`DEV`/`STAGING`/`PROD`), set per-env stack via CDK (`arbiter-stack.ts`).
`resolve_release` (Python) resolves that env's own pointer set at dispatch
time, returning `RESOLVED` / `NO_POINTER` / `LOOKUP_FAILED` (a lookup failure
is **not** the same as no pointer). When the switch is unset the gate is a
forward-compatible no-op.

<a id="release-gate-mode"></a>
**The dispatch gate has its own mode (CIT-734).** Both gates decide in the mode
of SSM parameter `/citadel/governance/release-gate/{env}`, not in the shared
`/citadel/governance/enforce/{env}`. Moving the shared mode to `strict` therefore
no longer refuses agents that have no release pointer yet; the two are flipped
separately. Every other governance gate keeps the shared mode.

- **Seed.** The parameter is a create-only seed in the governance stack
  (`ReleaseGateModeSeed`, `backend/lib/release-gate-mode.ts`): a deploy never
  rewrites a value an operator set.
  A new environment starts at `strict` when its name starts with `prod`, and at
  `shadow` otherwise (`dev`, `test`, `staging`, ...). Production therefore
  refuses an agent that has no pointer from its first deploy, and dev records
  what it would refuse until an operator flips it.
- **Allowed values and reads.** `permissive`, `shadow` or `strict`. The reader
  (`arbiter/governance/release_gate_mode.py`) caches a good read for 300
  seconds. A failed read serves the last known good value, else `strict`, and
  retries after 30 seconds. A missing parameter, an invalid value or an unset
  `RELEASE_GATE_MODE_PARAMETER` reads `strict` and counts in
  `GovernanceModeUnresolved` (`citadel-governance-mode-unresolved`).
- **Organisation override.** The effective mode is the stricter of the
  parameter and the dispatching organisation's `enforcementMode`. An
  organisation can tighten the gate and cannot loosen it.
- **`shadow`.** The gate runs, the dispatch proceeds, and every dispatch with no
  pointer emits `ReleaseDispatchWouldBlock` (grandfathered or not). The
  `citadel-release-dispatch-would-block` alarm fires on it
  ([RUNBOOKS.md](RUNBOOKS.md#citadel-release-dispatch-would-block)). To read it,
  graph `Citadel/Workflows ReleaseDispatchWouldBlock` by `WorkflowId`
  (dimensions `ReleaseDispatchMode`, `WorkflowId`) and compare with
  `ReleaseDispatchEvaluated`.
- **Flip to `strict`**, once the would-block count is explained (pointers cut
  and promoted, or the refusal accepted):

  ```bash
  aws ssm put-parameter --name /citadel/governance/release-gate/<env> \
    --value strict --overwrite
  ```

  A warm container sees it within 5 minutes. Roll back with `--value shadow`.
  Unlike `setGovernanceMode`, this write has no transition check and no audit
  event beyond the SSM parameter history and CloudTrail.

The pointer is read for the **dispatch organisation** and the agent's
**registry record id** (CIT-713):

- Supervisor: the orchestration row's `orgId` and the agent row's `agentId`
  (the agent name only when the row has no `agentId`). Step runner: the
  execution row's `orgId` and the node's `agentId`. A pointer written for
  organisation A does not resolve for a dispatch of organisation B.
- A dispatch with no organisation does no lookup. Under `strict` it is refused
  (`release_lookup_failed` on the supervisor, `release_org_unconfigured` on the
  step runner); under `shadow` it records a would-block and proceeds.
  `RELEASE_DEFAULT_ORG_ID` is no longer read by either gate.
- The seeded system agents read one more scope (CIT-744, section 19): when the
  dispatching organisation has no pointer for an agent whose own row carries
  the all-organisations sentinel as `orgId`, the pointer under that scope
  resolves. The organisation's own pointer wins, and no other agent falls back.
- With no pointer, `strict` refuses unless the agent is grandfathered. The
  creation time is the agent row's `createdAt`. A row with no readable
  `createdAt` is not grandfathered under `strict` (reason
  `created_at_unresolved`). An agent created at or after the cutoff and
  without a pointer for its organisation and environment is refused.

**Before raising an environment's release gate to `strict`**, count (read-only) the agents that
would be refused: those whose row `createdAt` is at or after the
`/citadel/governance/effective_at/{ENVIRONMENT}` cutoff, or missing, and that
have no pointer for the organisation and environment in
`EnvironmentReleasePointersTable`. Run, from `backend/`:

```bash
npm run release-gate:count-refusals -- --env <env> --region <region>
```

It prints one `[FINDING]` line per agent and a summary (`would be refused`).
It reads one SSM parameter, scans `citadel-agents-<env>` and does a GetItem per
at-risk agent on `citadel-environment-release-pointers-<env>`; it writes
nothing (no `--apply`). A seeded platform agent is looked up under the
all-organisations scope (section 19). It uses the deployment cutoff, so an
organisation with its own cutoff override is not covered. If the cutoff is
absent, empty, `__EMPTY__` (the seeded value) or not an ISO-8601 timestamp, the gate
grandfathers nobody under `shadow` or `strict`; the count then grandfathers no
agent and prints `cutoff unusable (<value>)`. Promote a release for
each listed agent, or accept the refusal. Under `shadow` every dispatch without
a pointer counts as `would_block` in the release-dispatch metric, grandfathered
or not, so rely on the count above, not on that metric, to size the effect.

The same count sizes the flip of `/citadel/governance/release-gate/{env}` to
`strict`.

## 12. Bootstrapping a new environment's first pointer

(The seeded system agents need none: the seeder writes theirs, section 19.)

The first promotion into an empty target env has **no baseline** to
compare against. Under the default policy, `NO_BASELINE` is a fail state
(`allowNoBaselineOnAbsoluteFloors = false`). To bootstrap, either set
`allowNoBaselineOnAbsoluteFloors = true` (pass on absolute floors alone)
or perform the first move in **shadow** mode.

`allowNoBaselineOnAbsoluteFloors` is a field of the organisation's promotion
policy (section 5). It is written by `setPromotionPolicy`, which needs `admin`
or `org-admin` and accepts only the caller's own organisation. To loosen it for
DEV alone, set it in `perEnvironmentPolicyOverrides.DEV`: DEV has no
predecessor, so the prod-no-looser-than-staging rule is not touched. The
absolute floors still apply, so the first release's eval run must meet them.
The release-path smoke harness reads this field before it writes anything and
leaves the one-time call to an operator:
`scripts/smoke/release-path/RUNBOOK.md`, step 1e.

## 13. Rollback (distinct operation — not built here)

Rolling back = promoting the `previousReleaseId` back into the
environment. The gate still applies. Because adjacency uses the
predecessor's **current** pointer, a plain rollback of a superseded
release is intentionally blocked by `PromotionLadderError`; a break-glass
rollback path is a separate operation and is **not** part of
`promoteEnvironmentReleasePointer`.

For a **canary**, the rollback IS built: the manual surface is the
existing `abortCanary` (decision D5), and an automated, metric-driven
`AUTO_ABORT_CANARY` is performed by the auto-rollback evaluator (§17).
Full-release (stable-pointer) automated rollback remains deferred (D4).

## 14. Incident triage

| Symptom | Likely cause / action |
|---|---|
| `PromotionLadderError` | Predecessor env's current pointer ≠ this release. Promote the lower env first, or confirm you are not trying to rollback a superseded release. |
| `ReleaseGateError` | Quality gate FAIL (regression, threshold, stale evidence, or `EVIDENCE_NOT_FRESH`: the candidate pins the baseline's own run for different content) **or** a prod<staging monotonicity inversion. Inspect the ledger finding's `reasons`. |
| `ReleaseApprovalRequiredError` | Strict mode; supply `approval: { approved: true }`. |
| `ConcurrentPromotionError` | Two promotions raced; the loser's transaction (pointer + history) was atomically rejected. Reload and retry. |
| Dangling pointer / unexpected release live | Read `environmentReleasePointerHistory` (§8) to reconstruct the move sequence. |

## 15. Metrics / alarms

Promotion outcomes are observable via the governance ledger findings and
the `release.pointer.moved` event stream; wire dashboards/alarms off
those (deny-rate, gate-refusal-rate, monotonicity-refusal-rate) alongside
the platform-health SLO alarms in [OBSERVABILITY.md](OBSERVABILITY.md).


## 16. Canary agent releases (attribution-only interim)

Canary lets an operator mark a *candidate* release alongside the current
*stable* release for one `(agent, environment)` and **label** a bounded,
deterministic fraction of dispatch as belonging to the candidate arm — then
promote the candidate to 100% or abort back to 0% as a single, audited
pointer move. **Canary does not serve traffic from the candidate today**: the
label is an attribution, and every dispatch runs the same live agent config
(see the scoping note below; `arbiter/governance/release_resolution.py`,
"ATTRIBUTION ONLY").

> **HONEST SCOPING — read this before using canary.** This is an
> **attribution-only** interim (decision D2). **Both arms run the identical
> live agent config today.** The canary does **not** yet change agent
> behavior: there is no release→config binding, so a dispatch routed to
> the `candidate` arm executes the same prompts/model/tools/policy as the
> `stable` arm. What the canary DOES do is **deterministically label**
> which release *would* serve each session (the arm) and record that label
> on usage rows, the cost ledger, findings, and the `CanaryAssignment`
> CloudWatch metric (dimensioned `ReleaseArm=stable|candidate`), so you can
> measure the split and per-arm cost/quality *before* behavioral binding
> is built. Do **not** present canary to stakeholders as behavioral
> traffic-shifting until the release→config binding lands as a separate,
> separately-gated change. The pointer/history `transitionType`
> (`CANARY_START|REWEIGHT|PROMOTE|ABORT`) and this section are the record
> of that limitation.

### Assignment (deterministic, sticky)

The arm is a **pure** function `assignArm(stickinessKey, percentBasisPoints,
salt)` (mirrored byte-for-byte in TS `canary-assignment.ts` and Python
`canary_assignment.py`, guarded by a cross-language parity fixture):
`bucket = sha256(salt + ":" + key)[:8] mod 10000`, `candidate` iff
`bucket < percentBasisPoints`.

- **Stickiness key (decision D1):** assigned ONCE at flow entry from a
  **server-minted** envelope field — `orchestrationId` (supervisor) /
  `executionId` (stepRunner). Never read from a client-supplied field; any
  external `releaseArm`/`resolvedReleaseId` claim on the envelope is
  stripped at the boundary and re-minted server-side. `conversationId`
  threading is NOT wired yet, so a chat spanning multiple orchestrations
  may re-bucket between orchestrations (within one orchestration/execution
  it never mixes arms).
- **Salt (decision D3):** minted once at `startCanary`, **preserved
  verbatim across every reweight**, cleared only on promote/abort. Because
  the salt (hence every key's bucket) is fixed across a reweight, changing
  the percent only re-buckets keys the threshold crosses — a one-way
  delta-band move — never a wholesale flap. There is **no pin store**.

### Operations & RBAC (decision D6)

| Action | Permission | Gate |
|---|---|---|
| `startCanary` | `release:canary` | Full ladder adjacency (D7) + quality gate + approval — identical to a promotion, so a candidate cannot be labelled on traffic that skipped the ladder. The candidate does not serve the traffic it is labelled on (attribution only). Also enforces the org ceiling (below). |
| `reweightCanary` | `release:canary` | Ceiling only; salt preserved; NO re-gate. |
| `promoteCanary` (→100%) | `release:canary` **AND** `release:promote` | Re-runs the FULL ladder + quality gate + approval (decision D4) — max blast radius, freshest evidence. Sets `stable := candidate`, clears canary. This is the move that changes what the pointer says is live. |
| `abortCanary` (→0%) | `release:canary` | None (reverting to the already-live stable is always safe). Clears canary. |

Every transition is ONE version-gated atomic `TransactWriteItems` (pointer
+ history), same optimistic lock as a promotion — a raced transition loses
with `ConcurrentPromotionError` and writes nothing.

### Org ceiling (decision D5)

`canaryMaxBasisPoints` bounds the maximum canary fraction. **Default 2500
(25%)**; raise it explicitly per-org/per-agent/per-env through the existing
`PromotionPolicy` override chain. It is a **tightening** ceiling
(`prod ≤ staging`, enforced by the same monotonicity check as latency/cost/
evidence-age), so a prod canary can never label a wider fraction than
staging. An UNREADABLE policy refuses the canary change fail-closed —
`CanaryCeilingError`.

### Triage

| Symptom | Likely cause / action |
|---|---|
| `CanaryCeilingError` | Requested percent > org `canaryMaxBasisPoints`, or the policy is UNREADABLE. Lower the percent or raise the ceiling. |
| `CanaryStateError` | No active canary for that `(agent, env)` (reweight/promote/abort), or no stable pointer to canary against (start). |
| `PromotionLadderError` at start/promote | Predecessor env's current pointer ≠ candidate (D7/D4). Promote the lower env first. |
| Everyone on stable despite a canary | The choke point failed to thread a server-minted stickiness key — the safe degradation. Check `orchestrationId`/`executionId` presence. |


## 17. Automated metric-driven rollback (auto-rollback evaluator)

A scheduled evaluator can automatically **abort a breaching canary** —
zeroing the candidate arm back to the human-promoted stable release —
without an operator in the loop. It is **opt-in, fail-safe, and
canary-abort-only** in v1.

### What it does (and does NOT do)

- **Attribution-only canaries (§16).** Both arms run the same agent config
  today, so the per-arm cost and latency signals compare two labels of one
  release. An abort here reverts a label and the pointer, not a behaviour.
  Treat the evaluator as plumbing that is ready for the release→config
  binding, and do not read a quiet evaluator as evidence the candidate is
  healthy.
- **Action scope (decision D4): `AUTO_ABORT_CANARY` ONLY.** The evaluator
  can only zero a candidate arm (leaving the stable `releaseId`
  untouched). It has **no promote path and cannot flip the stable
  pointer** — by construction it can never move the pointer *below* the
  last human-promoted stable (the "floor"). Its IAM role grants no
  promote capability; the abort-only bound is additionally enforced in
  code by the shared store helper `performAutoAbortCanary`, which mints
  the `promotedBy = "system:release-rollback-evaluator"` principal and the
  `AUTO_ABORT_CANARY` transition **server-side** (caller-supplied values
  are never honored).
- **Metric scope (decision D3): cost-per-invocation + model-call p95
  latency ONLY.** These are the only two signals with per-arm attribution
  today (via the cost ledger's `releaseId` + `releaseArm`, written from
  the arbiter usage rows). `errorRateMax`, `policyViolationFindingRateMax`,
  and `driftScoreMax` are accepted as **policy fields** but always resolve
  to `INSUFFICIENT_DATA` and **never trigger** until their per-arm
  attribution lands (finding-rate is an E12 follow-up; drift is gated on
  prod-sample arm attribution that does not exist yet). Missing data
  **never** rolls back.
- **Fail-safe everywhere.** Auto-rollback is off unless an org sets
  `rollbackPolicy.enabled = true` AND authors a threshold. A `null`
  threshold is "not evaluated". A candidate arm with fewer than
  `minSampleCount` samples yields `INSUFFICIENT_DATA` (no action). An
  UNREADABLE policy → the evaluator does nothing.

### Configuring it

`rollbackPolicy` is a distinct sub-object on the **same**
`PROMOTION_POLICY_CONFIG_TABLE` row as the promotion policy (decision D1),
with the identical `DEFAULT ← org ← per-agent ← per-env` field-level merge
and admin authz. Example (per-env):

```
perEnvironmentRollbackOverrides: {
  staging: {
    enabled: true,
    costPerInvocationMaxMicros: 1500,   // candidate-arm ceiling, micros
    latencyP95MaxMs: 6000,              // candidate-arm model-call p95 ceiling
    minSampleCount: 20,                 // below this → INSUFFICIENT_DATA
    evaluationWindowMinutes: 15,
    action: "ABORT_CANARY"
  }
}
```

### Trigger cadence + detection latency (be honest about lag)

The evaluator runs on a **1-minute scheduled poll ONLY** (decision D2 — no
SNS/alarm subscription in v1). "Rolls back within one evaluation cycle"
therefore means **within roughly one minute of the metric being
observable** — NOT one minute from the bad request. The true
detection-to-action latency is:

```
poll interval (≤1 min)
  + cost-ledger WRITE LAG (a candidate-arm invocation is not queryable
    until its usage row has been ingested into the cost ledger — this is
    an eventually-consistent, event-driven path, not synchronous)
  + evaluationWindowMinutes (the lookback the p95/cost is computed over,
    default 15 min, must accumulate ≥ minSampleCount candidate samples)
```

So a freshly-started canary that is bad from the first request will not
auto-abort until enough attributed ledger rows exist in the window to meet
`minSampleCount`. This is deliberate (thin data must never trigger); tune
`minSampleCount` / `evaluationWindowMinutes` against your traffic rate. Do
not expect sub-minute reaction — the ledger write lag alone can exceed the
poll interval.

### Enumeration + the deploy-time GSI backfill gap

Active canaries are enumerated via the sparse **`ActiveCanaryIndex`** GSI
on the pointer table (decision D8 — never a Scan). The index marker
(`activeCanaryPk`/`activeCanarySk`) is written by the sole pointer writer
**only when a canary is present**, inside the same atomic Put; clearing
the canary removes it from the index in the same write.

> **BACKFILL GAP (operational):** the marker is maintained **going
> forward**. A canary that was **already active at the moment this feature
> deployed** has **no marker yet**, so the evaluator will not see it until
> its **next pointer write** (a reweight, or any move) re-materializes the
> item with the marker. To force-materialize markers for pre-existing
> canaries after deploy, reweight each active canary to its current
> percent (a no-op-percent reweight still rewrites the pointer and writes
> the marker). Audit active canaries via `environmentReleasePointerHistory`
> and reweight any that predate the deploy.

### Every auto-rollback is an audited finding (decision D6)

On a breach the evaluator: captures evidence → does the **version-gated**
abort write (the commit; its gap-free history row is the atomic legal
record) → writes a **write-once** `GovernanceFinding`
(`category: "auto-rollback"`, keyed `sha256(org#agent#env#fromVersion#action)`)
carrying the `rollback_evidence` (metric, arm, observed vs threshold,
sample count, window, from/to release) → best-effort emits
`governance.release.auto_rollback`.

**Exactly-once under concurrent evaluators** is the pointer's version
`ConditionExpression`: two evaluators racing the same version both attempt
the write, DynamoDB lets exactly one win, the loser gets
`ConcurrentPromotionError` and no-ops.

**If the finding write fails after the committed move**, the evaluator
emits the CloudWatch metric **`Citadel/Governance /
AutoRollbackFindingWriteFailure`** (alarm:
`citadel-auto-rollback-finding-write-failure-<env>`, wired to the SLO
alarm topic) so a committed-but-unrecorded rollback **pages** — the move
is still audited via the history row, and the deterministic finding id
lets a later run re-write the finding idempotently. Paging assumes the
environment's alarm delivery destination is configured and confirmed
(`ALARM_DELIVERY` — see `backend/.env.example`); otherwise the alarm
fires into a topic with no subscriber.

### Triage

| Symptom | Likely cause / action |
|---|---|
| Bad canary not auto-aborting | Check `rollbackPolicy.enabled`, a non-null threshold, and that the candidate arm has ≥ `minSampleCount` attributed ledger rows in the window. Remember the cost-ledger write lag + window. |
| Canary active before deploy never evaluated | Deploy-time GSI backfill gap — reweight it once to materialize the `ActiveCanaryIndex` marker (see above). |
| `AutoRollbackFindingWriteFailure` alarm firing | An abort committed but its ledger finding write failed. The move is audited via history; re-drive the finding (idempotent id) or investigate the governance-ledger write path. |
| Auto-rollback fired but stable changed | Should be impossible in v1 (abort-only leaves stable untouched). If observed, treat as a security incident — the auto path must only mint `AUTO_ABORT_CANARY`. |

## 18. Release diff (`releaseDiff`)

`releaseDiff(releaseIdA: ID!, releaseIdB: ID!): ReleaseDiff!` (Query,
`release-diff-resolver.ts` / `release-diff.ts`) computes a **per-constituent
semantic diff** between two immutable `AgentRelease` bundles: `agentConfig`,
one entry per prompt name, `execSpec`, one entry per model slot, `tools`
(list ±), `policy` (field-level delta), `evalEvidence` (pointer delta), and
`scoreVector` (per-dimension before→after movement, resolved from each
side's `EvalRun.scoreAggregates`). **Only changed constituents appear** —
an unchanged constituent is omitted entirely, never returned as a
zero-delta entry.

```graphql
query {
  releaseDiff(releaseIdA: "release-abc", releaseIdB: "release-xyz") {
    releaseIdA
    releaseIdB
    changes {
      kind        # agentConfig | prompt | execSpec | model | tools | policy | evalEvidence | scoreVector
      key         # constituent identity within kind (prompt name, model slot, ...)
      before
      after
      lineDiff    # prompt only
      fieldChanges # policy only
      movements   # scoreVector only
      truncated
    }
  }
}
```

**Authz.** Read-only, org-scoped like every other release read in this
codebase — there is no `release:read` permission (none of
`getCurrentEnvironmentReleasePointer` / `listEnvironmentReleasePointers` /
`environmentReleasePointerHistory` have one either); both releases must
belong to the caller's own org or the query throws (`ReleaseNotFoundError`
/ a distinct cross-org rejection).

**Size safety.** Each changed constituent is independently capped
(`MAX_CONSTITUENT_DIFF_BYTES`, 256KB) — an oversized constituent (e.g. a
huge prompt) is replaced with a `truncated: true` byte-count summary
instead of failing the query. The line diff is also skipped, before it
allocates anything, when the two texts together exceed that byte cap or when
the line-diff table would exceed `MAX_LINE_DIFF_CELLS` (4,000,000 cells, about
2000 lines on each side): a prompt of many short lines gets the same
`truncated: true` summary. The query itself never throws because a diff is
large.

**Embedded in the promotion approval finding, additively.** At approval
time (§7), `validatePromotionApproval` best-effort computes
`releaseDiff(currentStableReleaseId, candidateReleaseId)` and attaches it
as an additive `diff` field on the `release-promotion-approval` governance
finding, so the human approving a promotion sees the delta inline with the
decision. This is **the only eager releaseDiff call site** in the
codebase — every other use is on-demand via the query above. It is
defense-in-depth size-capped a second time over the *whole* serialized
diff (`MAX_APPROVAL_DIFF_BYTES`, 256KB, distinct from the per-constituent
cap) and is **never blocking**: no current stable pointer yet (first
promotion), the stable release already being the candidate (no delta), or
any read/compute failure all resolve to simply omitting the `diff` field —
the approval decision and its finding are recorded identically either way.

**UI — API-only interim.** No release-detail surface exists in
`frontend/src` today (grep confirms it — same interim-pattern acknowledged
elsewhere in this epic for canary/auto-rollback: ship the API, defer the
UI). Until a release-detail view is built, consumers read `releaseDiff`
directly (GraphQL Explorer, or by reading the embedded `diff` field on the
`release-promotion-approval` finding via the governance UI's existing
finding views) rather than a dedicated diff screen.

## 19. Seed releases: the seeded system agents (CIT-744)

**What they are.** The seeder (`arbiter/seedConfig/index.py`) creates four
system agents: `fabricator`, `demo-echo-agent`, `demo-router-agent` and, in
non-production environments only, `smoke-idempotency-agent`. They belong to no
organisation: their rows carry the all-organisations sentinel `All Organizations`
as `orgId`. `cutAgentRelease` refuses a caller whose organisation differs from the
agent record's, so no organisation can cut a release for them (section 3), and
without a release a `strict` gate (section 11) would refuse the Supervisor's
dispatch to the fabricator and the Echo Demo workflow. A new production
environment seeds the gate `strict`, so this would happen from its first
deploy.

**What the seeder writes.** For each seeded agent, at seed time, it writes under
the all-organisations scope (`arbiter/seedConfig/seed_release.py`):

- One **release**, keyed by a sha256 content hash of what the seeder deploys for
  that agent: its row content, its config and, for an agent with a module, the
  digest of the module it uploads. It has `orgId = All Organizations`,
  `createdBy = seedConfig`, **`evidenceType = seed`**, an empty `execSpecId`
  (version 0) and empty eval evidence. There is no execution specification and no
  eval run: the deploy is the review. The write is create-only.
- The **pointer** of the stack's own environment (`RELEASE_DISPATCH_ENVIRONMENT`),
  for the agent's registry record id (the key the Supervisor reads) and for its
  friendly name (the key the Echo Demo workflow nodes carry, read by the Step
  Runner). Both point at the same release.

**How they move.**

- A seed run with the same content writes nothing: the release exists, and the
  pointer already names it.
- Changed content (a new queue URL, a changed config, a changed module) writes a
  new release next to the old one, which stays untouched, and moves the pointer
  to it under the same version lock as section 1 (`previousReleaseId` keeps the
  old one, `version` goes up by one). The seed re-runs on every deploy that
  changes the seeder's source, and an operator can force it with
  `-c seedHealNonce=$(date +%s)`.
- A run without the release tables, or without `RELEASE_DISPATCH_ENVIRONMENT`,
  skips the step. A failed write (for example a denied grant) is logged as a
  warning and reported as `seedReleaseErrors` in the custom resource's response
  data; it does not fail the stack, and the agent then stays refused under
  `strict` until a later run succeeds.
- The seeder writes no pointer history row and no canary.

**What dispatch does.** Both choke points call the same `resolve_release`. When
the dispatching organisation has no pointer for the agent (a clean no-pointer
result, not a failed lookup) **and** the agent's own row carries the sentinel as
`orgId`, it reads the pointer under the sentinel scope once. The organisation's
own pointer always wins. An agent whose row carries any other `orgId`, or none,
never falls back. The release the seed pointer names must carry the sentinel as
its own `orgId`, or the lookup counts as failed. Mode, grandfathering and the
refusal reasons are unchanged; there is no exemption branch. A seeded agent
dispatched under a seed pointer resolves like any other release (`resolvedReleaseId`
is stamped on the orchestration).

**Nobody else writes that scope.** `cutAgentRelease`, `promoteEnvironmentReleasePointer`,
`startCanary`, `reweightCanary`, `promoteCanary` and `abortCanary` refuse a caller
whose organisation is the sentinel, before any read. The two stores refuse to put
a release or a pointer under it for any writer, the automated rollback path
included (`backend/src/utils/seed-scope.ts`). A caller's organisation is the
`custom:organization` claim, which is an organisation name, so a user would hold
the sentinel only if an organisation or membership carried that name. That is
closed three ways: `createOrganization` refuses the name (also in other casing
and spacing), `assertOrgNameExists` (the check behind `assignUserRole` and
`adminCreateUser`) refuses it, and the pre-token trigger mints no organisation
claim for a membership row that carries it.

**IAM.** The seeder role may `PutItem` on the releases table (the table is
keyed by `releaseId`, so no key condition can restrict it to the scope; see the
residual in [RISK_REGISTER.md](RISK_REGISTER.md), RR-16), and `GetItem` and
`PutItem` on the pointers table with `dynamodb:LeadingKeys` limited to
`All Organizations`. It has no grant on the pointer history table.

**Operating notes.**

- To see them: read the pointers table at `orgId = All Organizations`, or the
  releases table for rows whose `evidenceType` is `seed`.
- A tenant cannot read them through the API: pointer reads are keyed by the
  caller's organisation, and `releaseDiff` refuses a release of another
  organisation.
- To retire a seeded agent from dispatch, remove its pointer row by hand; the
  next seed run writes it again if the agent is still seeded.
