# Approval-Required Tool Gating (v1: check-and-refuse)

Finding c947aa77. Implements a governance gate that **refuses** a designated
("gated") tool call at dispatch time unless a **valid, pre-granted, single-use
approval** already covers it.

> **Looking for pause-and-resume?** The per-organisation approval policies
> (`APPROVAL_POLICIES_TABLE`) are a separate gate that parks a node on a tool
> call and resumes it after a human decision. They leave this pre-grant gate
> untouched and run before it. See
> [GOVERNANCE_POLICY_MODEL.md](GOVERNANCE_POLICY_MODEL.md#9-approval-policies-tool-call-gate).

## ⚠️ What v1 is NOT

**This pre-grant gate does not park and resume.** It is **check-and-refuse**
(decision 6ac67191): a gated tool call that lacks a valid pre-existing approval
is **refused**. The call is not held, the node does not enter `awaiting_approval`
because of it, and a human granting an approval **during** a run does not
unblock the in-flight call. The approver must grant the approval **ahead of
time**; grant, then re-run.

Do not describe or market this gate as "request-and-approve" or a
"human-in-the-loop pause". It is a **pre-authorization gate**.

**Parking exists elsewhere in the platform.** Three mechanisms park work and
none of them is this gate:

| Mechanism | What parks | How it resumes or ends |
|---|---|---|
| Approval policies with action `require_approval` (`arbiter/workerWrapper/approval_policy_gate.py`; enforced in `strict` only, in `shadow` and `permissive` the finding says `would_require_approval` and the call proceeds) | The workflow node, as `awaiting_approval` (`arbiter/common/approval_requests.py`) | `approveExecution` or `denyExecution` (admin or architect, `backend/src/schema/schema.graphql`); `listAwaitingApprovals` lists them; `arbiter/timeoutWatchdog/index.py` expires an unanswered request |
| `pauseExecution` | A running execution, at the next dispatch boundary | `resumeExecution` |
| Supervisor `ESCALATE` decision with `APPROVAL_GATE_ENABLED=true` | The orchestration, as `awaiting_approval`, with the request on the orchestration row (scope `orchestration`) | The same `approveExecution` / `denyExecution` mutations, with the orchestration id as `executionId` and `nodeId` `__orchestration__`; the supervisor applies the decision (`resume_escalated_orchestration` in `arbiter/supervisor/index.py`, CIT-032). `listAwaitingApprovals` lists it next to parked executions (a read-only scan of the orchestration table, with `limit` applied to each source and one cursor per source in `nextToken`), and Governance, Escalations shows it as a "Supervisor escalation" row. The caller needs the admin or architect role and, unless admin, the orchestration's organisation; the request's `approverRole` is recorded but not enforced here, as for node requests. `arbiter/supervisorWatchdog/index.py` fails an orchestration whose request is past `expiresAt` (request time plus `APPROVAL_TIMEOUT_SECONDS`, default 86400) and denies the request, so an undecided wait ends closed (CIT-563, CIT-032). Events: [EVENTBRIDGE_CATALOG.md](EVENTBRIDGE_CATALOG.md#supervisor-escalation-wait-events-cit-032) |

The approval policies are described in
[GOVERNANCE_POLICY_MODEL.md](GOVERNANCE_POLICY_MODEL.md#9-approval-policies-tool-call-gate).

## Model

An approval is **pre-grantable** per the FULL tuple
`(orgId, workflowDefinitionId, nodeId, toolName)` (decision f0056afe):

- **NOT per execution** — the executionId is unknown before dispatch, so an
  approval cannot be scoped to it at grant time.
- **NOT per tool** — a bare `(tool)` grant would be a standing bearer grant
  usable by any workflow/node/org.

The grant carries a short **application validity** (`expiresAt`) that is
**distinct** from the DynamoDB **retention** attribute (`ttl`, the `LEDGER_RETENTION_DAYS` setting, 365 days by default; CIT-569, CIT-649). The
`ttl` keeps the audit row for accountability long after the approval stops
being usable; validity is checked in application code. **These are never
conflated** — a TTL deletion must never be the mechanism that "expires" an
approval, and an expired approval must never delete the audit record.

**Every approval is a grant of its own** (CIT-869). `decideToolApproval` stores a
new row each time it is called, with the id `tool-approval:<tuple digest>:<random
instance>`, and returns that row's id and the expiry it stored. An earlier grant
of the same tuple, expired or used, never blocks a later approval; and two
approvals within one validity window are two grants, so two runs. The worker
takes the **newest unexpired, unconsumed** grant of the tuple. A repeated call
(an approver who clicks twice, a client that retries) stores a second grant.

**Single-use consumption** (decision f0056afe): the first execution to use a
grant atomically **consumes** it (a conditional first-write-wins `PutItem` of a
consumption marker keyed by the **grant** `tool-approval-consumption:<tuple
digest>:<instance>`, recording the consuming `executionId`). Two concurrent
executions can never both consume one grant: the loser tries the tuple's next
grant, and is refused when there is none. A consumed or expired grant is never
accepted again; a re-run needs a fresh approval.

The id of a grant starts with the SHA-256 of the **full tuple** (no prefix
matching): any two distinct tuples produce distinct ids, so a partial match can
never widen an approval's scope. The worker rejects a row whose id is not of the
requested tuple.

**Rows written before CIT-869.** A grant stored by the earlier code has the id
`tool-approval:<tuple digest>` and its marker `tool-approval-consumption:<tuple
digest>`. The worker still reads it (a GetItem) as one more grant of the tuple:
it is accepted once, until it expires (at most 24 hours after it was written),
and one that was already consumed stays consumed. There is no migration script
and nothing rewrites those rows; they leave the table with their `ttl`.

## Node status on refusal (decision c0ca4576)

An approval-required-but-**absent** call **FAILS the node** (it does not
complete). This deliberately differs from a governance policy **DENY**, which
*completes* the node: a deny is **settled** (the policy will not change on a
re-run), whereas an absent approval is **transient and human-changeable** (a
human can grant one and re-trigger). Either way an **always-visible
`APPROVAL_REQUIRED` finding** is written to the governance ledger.

## Fail directions

| Situation | Outcome |
|---|---|
| Gated tool, no/expired/malformed grant | POLICY refusal → node **FAILS**, visible finding (`ApprovalRequiredError`, non-retryable) |
| Gated tool, grant already consumed | POLICY refusal → node **FAILS** (single-use exhausted) |
| Gated tool, incomplete scope context (e.g. supervisor path) | Fail-safe refusal → never runs unapproved |
| Unreadable gated set / approval record | INFRA refusal → node **FAILS loud** (`ApprovalReadError`, retryable) |
| Malformed grant record | Treated as invalid → **requires** approval (fail-safe) |
| Ungated tool | Unaffected (opt-in set) |

## Wiring

- The gated set is **opt-in and explicit** (`APPROVAL_REQUIRED_TOOLS`),
  assembled **server-side** on the dispatch path exactly like `DENIED_TOOLS`,
  and delivered via the subprocess env — **never** via the S3-hosted tool
  module (finding 588c7fb8, which runs stale). Configure it via the CDK context
  key `approvalRequiredTools` (comma-separated).
- The check runs **inside the governance evaluation, before the idempotency
  reserve** (`ComposedToolHook`), so a refusal leaves **zero** tool-execution
  ledger reservations (inherits the deny-before-reserve proof, finding
  027c4a89). The refusal yields an **error-status ToolResult** — it never
  raises (finding ee38af53).
- Approvals are stored in `GOVERNANCE_LEDGER_TABLE` (sole HASH key `findingId`)
  under the categories `tool-approval` (grant) and `tool-approval-consumption`
  (single-use marker). The grants of one tuple share the `workflow-index`
  partition `TOOL_APPROVAL#<tuple digest>`; the worker reads them with one
  **Query** of that partition (newest first, grants written in the last 24
  hours, at most 100 per call), plus a GetItem for a row of the old format. The
  index is eventually consistent, so a grant can become usable a moment after it
  was stored (the run is refused until then, never accepted early). The worker's
  role may only `dynamodb:Query` the `workflow-index` ARN, and only for
  partitions that begin `TOOL_APPROVAL#` (`dynamodb:LeadingKeys`); the
  `decideToolApproval` resolver keeps `dynamodb:PutItem` only.
- Granting: the `decideToolApproval` mutation, gated by the dedicated
  **`tool:approve`** permission (architect/admin only) with an **org match**.
  `decidedBy` is **server-derived** from the caller's Cognito identity — there
  is no `decidedBy` input field; a caller can never author who decided.

## Separation of duties (explicit v1 choice)

The pre-grant model **decouples** the approver (`decidedBy`, at grant time)
from the executor (the principal that triggers the run and whose executionId
consumes the grant). v1 does **not** hard-block an operator approving a tool
they will later trigger — pre-granting is inherently ahead-of-time and there is
no single "requester" identity at grant time to diff against. The consuming
`executionId` is recorded on the consumption marker so an auditor can correlate
who approved vs which run consumed it. A strict `requester ≠ approver`
enforcement is **deferred**, not silently assumed.

## Separation of duties for execution specifications and strict release promotions (CIT-697)

Decision 34441a33 (2026-12-08), option B: the requester of an execution
specification, and the author of a release promoted under strict governance,
may not approve it. The three-reviewer vote of 2026-12-14 (decision D13)
staged the rule with a mode parameter of its own, because the shared
`/citadel/governance/enforce/<env>` is already `strict` in dev and would have
refused at once.

**What the rule compares.**

| Path | Requester | Approver | Where |
|---|---|---|---|
| Execution specification | `createdBy` of the specification, every identity in its `revisedBy` list and its `submittedBy` | the caller of `approveExecutionSpecification` | `backend/src/lambda/execspec-resolver.ts` |
| Release promotion | `createdBy` of the `AgentRelease` | the caller who supplies `approval.approved = true` | `validatePromotionApproval` in `backend/src/lambda/environment-release-pointer-resolver.ts`, reached by promoting a pointer, starting a canary and promoting a canary |

The release check runs only when `/citadel/governance/enforce/<env>` is
`strict`, the mode in which an approval is required. A seed release, written
by the deploy with no author, is not checked. A denial (`approved = false`) is
never refused by this rule. A specification with no `createdBy` is not a
self-approval.

**Revisers and the submitter (CIT-818).** A revise rewrites the content of a
rejected specification and leaves `createdBy` alone, so the creator check alone
let one architect revise another's specification, submit it and approve it. The
revise mutation now appends the caller to `revisedBy` (once per person, in
order) and the submit mutation sets `submittedBy`. The approver may not be the
creator, any reviser or the submitter. The same mode parameter governs it, and
the same log line and metric record it. A row written before this change has
neither attribute and is compared with `createdBy` alone; its first revise or
submit starts recording. The attributes are not in the GraphQL schema.

**The mode parameter.** `/citadel/governance/separation-of-duties/<env>` holds
`permissive`, `shadow` or `strict`. It is a create-only seed of the governance
stack: `strict` when the environment name starts with `prod`, `shadow`
otherwise, never rewritten by a deploy.

| Mode | A self-approval |
|---|---|
| `permissive`, `shadow` | goes through. One `separation_of_duties_would_block` log line and a `SeparationOfDutiesWouldBlock` count (per `Path`, and on the series with no dimension) record it. The alarm `citadel-separation-of-duties-would-block` fires on the count. |
| `strict` | is refused with `SeparationOfDutiesError` before any write, finding or event. One `separation_of_duties_refused` log line and a `SeparationOfDutiesRefused` count (per `Path`) record it. No alarm. |

An unreadable parameter, an invalid value or an unset
`SEPARATION_OF_DUTIES_PARAMETER` reads `strict` (fail closed) and counts in
`SeparationOfDutiesModeUnresolved`. The mode is read only when requester and
approver are the same identity. A warm container caches a good read for 300
seconds.

**What is not in this change.** No break-glass for an organisation with one
eligible approver (option B of D13 stays undecided), no finding written on a
refusal (the log line and the metric are the record), no check on
`approveExecution` (`decidedBy` against `triggeredBy`) and none on tool
pre-grants (the section above). A platform admin cannot approve in another
organisation's project under the role gate (`strict`, RR-08 in
[RISK_REGISTER.md](RISK_REGISTER.md)), so an admin is not a second approver
there; this change adds no exception for it.

**Owner step: flip to `strict`.** An AWS write; it needs the owner's word. Do
not run it before the soak evidence is in:

1. `SeparationOfDutiesWouldBlock` by `Path` (namespace `Citadel/Authz`) and the
   `separation_of_duties_would_block` lines in the log groups of the
   execution-specification and release-pointer resolvers, over a window with
   real approvals (a quiet window proves nothing). Each datapoint is explained
   or accepted.
2. Every organisation that approves has at least two eligible approvers
   (`admin` or `architect` rows of `UserOrgMembership`, index `orgName-index`).
   An organisation with one cannot approve its own work after the flip until a
   second user is added (`assignUserRole`).
3. `SeparationOfDutiesModeUnresolved` is 0.
4. Flip: `aws ssm put-parameter --name /citadel/governance/separation-of-duties/<env> --type String --value strict --overwrite --region <region>`.
   Roll back with `--value shadow`. A warm container sees it within 5 minutes.

The alarm runbook is
[citadel-separation-of-duties-would-block](RUNBOOKS.md#citadel-separation-of-duties-would-block).
