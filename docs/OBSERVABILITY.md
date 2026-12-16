# Observability — Waterfall Trace Viewer

User-facing guide to the waterfall trace viewer added in architect task
`60ba09e4` (backend pass in `2c89844`, frontend pass in this change). For the
underlying trace-propagation contract, authorization matrix, and residual-risk
statement, see `docs/TRACING_RUNBOOK.md`.

**Account-setting caution — CloudWatch Transaction Search.** AgentCore
Observability (the managed GenAI views for AgentCore-hosted agents, e.g. the
intake runtime) requires enabling CloudWatch Transaction Search — and that
account-wide switch redirects X-Ray traces to CloudWatch Logs, after which
the X-Ray APIs this viewer is built on return nothing, for every Lambda in
every stack. Before touching that account setting (or planning any AgentCore
agent tracing), read "Account tracing settings — Transaction Search" at the
top of `docs/TRACING_RUNBOOK.md`: it states the constraint, the two coherent
choices (port the viewer to Transaction Search span queries vs. stay on the
X-Ray APIs and accept that AgentCore agents remain invisible to tracing),
and what the intake container is still missing before it emits telemetry at
all.

**Trace backend — a supported adopter choice.** `trace-query-handler.ts`
dispatches on the `TRACE_BACKEND` env var (`xray` | `spans`), configured via
`backend/.env` — see `backend/.env.example`. The default is `xray` (no
prerequisites, correct out of the box); `spans` queries CloudWatch Logs
Insights over `aws/spans` instead of the X-Ray APIs, and shapes results into
the same `TraceEntry`/`TraceSpan` types so this page's behavior below is
identical either way. Selecting `spans` requires CloudWatch Transaction
Search to already be enabled in the target account/region — see "Account
tracing settings — Transaction Search" in `docs/TRACING_RUNBOOK.md` for the
cutover procedure and its schema-verification step before choosing `spans`
in any real account.

## What it is

A one-click waterfall view of the X-Ray spans behind a workflow execution or
an agent conversation: nested span tree, per-span durations drawn as
proportional bars, and fault/error/throttle badges — so you can see exactly
where time went and where something failed, without leaving the app.

## Opening a trace

There is no separate "search for a trace" step for normal use — the viewer is
reached by clicking **View trace**:

- From an execution's detail sheet (Agent Apps → an app → Executions tab →
  open an execution) — opens the trace for that execution.
- From a project's conversation view (the chat header, next to the document
  panel toggle) — opens the trace(s) linked to that conversation.

Both deep links land on `/observability/trace/:kind/:id`, which resolves the
execution or conversation to your organization and fetches the matching
X-Ray trace(s). A user can only open traces for executions and conversations
owned by their own organization (server-enforced 403 otherwise). A platform
admin is held to the same rule once the role-gate mode is `strict`; under
`shadow` or `permissive` it can open another organization's trace, and each
such read is counted (see the authorization matrix in
`docs/TRACING_RUNBOOK.md`).

## Reading the waterfall

- Each **trace block** is one X-Ray trace (there can be more than one per
  execution/conversation — one Lambda/worker hop can produce its own trace).
- Rows are **spans**, indented by nesting depth, with a collapsible chevron
  when a span has children.
- The horizontal bar's position and width are proportional to the span's
  start offset and duration within its trace — read left-to-right against
  the duration ruler at the top of each trace block.
- A `fault`, `error`, or `throttle` badge appears on the trace header and/or
  the individual span, in that precedence order.

## Honest states

The viewer never fakes data. If a trace can't be shown, you'll see one of:

- **Loading** — fetching in progress.
- **Indexing** — X-Ray hasn't finished indexing the trace yet (typically
  resolves within ~90 seconds of the execution/conversation completing); the
  page auto-retries once and offers a manual retry.
- **Empty** — no trace was recorded (a sampling miss, or the flow's tracing
  hasn't been stitched yet).
- **Not authorized** — you don't have access to this execution/conversation's
  trace (another organization's, a platform admin's under `strict` included).
- **Unavailable** — the trace API isn't configured for this deployment.

**Troubleshooting a browser-only failure that `curl` doesn't reproduce:**
if `FRONTEND_ORIGIN` was not supplied at deploy time, the `costHttpApi`'s
CORS `AllowOrigins` falls back to a blocking placeholder origin
(`https://frontend-origin-not-configured.invalid`). The API itself is
healthy and answers a direct `curl` request normally, but every browser
call — the trace routes above and the cost dashboards alike — fails
preflight as a generic network error, not a typed state the UI can
distinguish (it will not present as "Unavailable" or "Not authorized";
the request never completes). Fix: redeploy `TelemetryStack` with
`FRONTEND_ORIGIN` set to the actual deployed frontend origin (after this
branch's telemetry-stack is deployed).

## Per-node metrics in execution inspection

Beyond the waterfall trace, opening an execution's detail view
(`ExecutionDetailSheet`) surfaces per-node telemetry directly in the UI:
duration, queue wait (dispatch → worker-start), cold start, and retry
count for each node, sourced from `execution-resolver.ts` off the same
`NodeDurationMs`/`NodeQueueWaitMs`/`NodeColdStart` values the platform
health dashboard's widgets read (see "Platform-Health Dashboard + SLO
Alarms" below) — one telemetry pipeline feeding both the aggregate
dashboard and the per-execution inspection view.

## No raw trace-id lookup

There is no way to open a trace by its raw X-Ray trace id. The console had an
admin-only input and sidebar entry for it, and the API had
`GET /traces/{traceId}`. A raw trace id has no organization it can be checked
against (unlike an execution or conversation id), so the route returned any
organization's trace to an admin. CIT-657 PR 7 (decision 1bdd694c P6 B) removed
the input, the sidebar entry, the route and the handler branch.

## Execution replay package (CIT-026)

A "Download replay package" button appears next to "View trace" on
execution inspection, and above the waterfall for execution/conversation
deep links (a replay package always needs an ownership entry key). Replay
package download is **not** admin-only — every member of the owning org can
download it, since ownership is resolved the same way as
`by-execution`/`by-conversation`. See `docs/REPLAY_PACKAGE.md` for the full
envelope contract, the sanitisation/fail-closed-gate guarantee, and the
eval-ingestion contract.

## Configuration note: `aws_cost_api_url` reuse

The trace query routes (`/traces/by-execution/{id}`, `/traces/by-conversation/{id}`) were added to the **same** API Gateway HTTP API that
already serves the cost dashboards (`TelemetryStack`'s `costHttpApi`), behind
the same Cognito JWT authorizer and CORS configuration. The frontend
`traceService` therefore reads the **same** configuration key the cost
service already uses — `serverService.getConfig()?.costApiUrl` (surfaced to
the frontend as `aws_cost_api_url`) — rather than introducing a new config
key or a new CDK output. If `aws_cost_api_url` isn't configured for a given
deployment, both the cost dashboards and the trace viewer report themselves
as unavailable with zero network calls.

This means `aws_cost_api_url` is a slight misnomer now that it also serves
tracing — a documented tradeoff, with an optional future rename to
`aws_telemetry_api_url` tracked as tech debt, not addressed in this change.

## Supervisor log content (CIT-717)

The supervisor Lambda's log carries metadata about an orchestration and never
its conversation. Message text, tool input, tool output, model output, the
task text and the dispatch payload are not written to stdout or `logging`.

Before each Converse call it writes one JSON line with `action: "bedrock_call"`
and these fields: `orchestrationId`, `round`, `messageCount`, `totalChars`,
`roles` (a count per role) and `toolNames` (de-duplicated, each cut to 64
characters, at most 20). After the call it writes `action: "bedrock_response"`
with `orchestrationId`, `round`, `latencyMs`, `stopReason`, `textBlocks`,
`textChars` and `toolNames`. A failed orchestration logs the error class, the
error message cut to 500 characters, and the traceback frames without the
exception text. `orchestrate()` then re-raises a `RuntimeError` of the form
`<original class>: <first 500 characters>` (raised `from None`), so the Lambda
runtime's own log of an unhandled exception holds the same cut text and no
more. The first 500 characters of a Bedrock error can still quote the request.
The retry line in the circuit breaker cuts the Bedrock error text to 200
characters. The approval-resume paths `_dispatch_approved_calls` and `_apply_denial` still
re-raise the original infrastructure exception (DynamoDB, SQS, approval gate);
they never call Converse, so they carry no conversation text.

`arbiter/supervisor/__tests__/test_supervisor_log_hygiene.py` runs the loop
with a marker string in a user message, a tool result and the model reply and
fails if the marker reaches the log. Its AST guard fails when a `print` or
`logger` call in `arbiter/supervisor` passes a conversation-bearing variable.
The guard is name-based: it checks a fixed list of variable names, so a new
variable that holds conversation text needs its name added to that list.

This covers the supervisor only. Log events written before this change stay in
CloudWatch until their log group's retention removes them.

## Decision <-> runtime trace linking

Two one-click links between a governance decision and the runtime trace it
was made inside of (architect task `9b3f4f78`). Full contract in
`.kiro/specs/governance-ui/graphql-contract.md`; this section is the
user-facing summary.

**From a governance finding -> "what actually ran"** (Governance ->
Tracer): the finding header shows the runtime trace link, as follows.

- If the finding carries a stamped `traceId` (X-Ray trace id captured at
  the moment the finding was written), the `traceId` is shown as a copyable
  string for everyone, an admin included: there is no raw trace-id route to
  open it (a raw id can't be ownership-checked), so the console doesn't link
  to one. A **View execution trace** fallback using the finding's
  `workflowId` goes through the ownership-gated by-execution route.
- If the finding predates this feature (the ledger is write-once — old
  rows can never be retro-stamped), a disabled **View runtime trace**
  button shows a tooltip saying so, and the same `workflowId` fallback is
  offered.
- If the trace API isn't configured for this deployment, the link is
  hidden entirely rather than shown broken.

**From a runtime trace -> "why was this allowed?"** (Tracer ->
Governance): the waterfall page shows a **Governance decisions (N)** panel
below the trace, populated from the loaded trace's `execution_id`
annotation (falling back to `correlation_id`). N=0 renders as "No
governance decisions recorded for this execution" — true whether none were
written or the execution ran ungoverned. A missing annotation renders
"Execution id unavailable on this trace — cannot look up governance
decisions" instead of attempting a lookup. A query failure renders inline
without breaking the waterfall.

**Known limitation (read before treating the fallback/panel as
authoritative):** the fallback/panel above both key off `workflowId` /
`execution_id`, which for supervisor-dispatched governance findings today is
the supervisor's own `orchestrationId` — a separate identifier from the
StepRunner `executionId` used by runtime traces. They are not guaranteed to
be the same value. The `traceId` primary link does not have this problem
(it's the trace the finding was actually written inside), but the
`workflowId`-keyed fallback and the runtime→decision panel may legitimately
come back empty/not-found even for a governed execution. Treat a hit as
signal, not an absence of a hit as proof nothing was governed.

**BOUNDED SCAN as of Pass 2 (design §4, decision f1cbd5ef) — runId pivot:**
`getDecisionTrace` additionally surfaces `finding.runId` and a
`linkedExecutionId` pivoted from it: when the finding carries a
server-minted `runId` (Pass 1), the resolver runs a bounded, paginated Scan
of the executions table (capped at 1000 items examined) looking for a row
whose own `runId` matches AND whose `orgId` matches the finding's org (a
cross-org match is skipped, never surfaced) — unlike the
`workflowId`/`orchestrationId` fallback above, `runId` is minted once per
dispatch and does not suffer the orchestrationId/executionId identifier
mismatch. `linkedExecutionId` is `null`, never an error, when: the finding
predates runId stamping (write-once ledger, no backfill), no execution row's
`runId` matches within the scan cap, or the only matching row belongs to a
different org. A `null` here means "not found within the bounded scan," not
a guarantee that no matching execution exists — it does **not** distinguish
"confirmed absent" from "cap-truncated" in the API response itself (the
`String` return type has no field for that); a cap-truncation is instead
logged at `warn` in the resolver so operators can tell the two apart in
CloudWatch. This pivot becomes a true guarantee only once a dedicated GSI on
`runId` (deferred per design — "+1 GSI findings" is future work) replaces
the capped Scan with an exact Query. The `workflowId` fallback remains
available as a secondary signal regardless of `linkedExecutionId`'s value.

**Still best-effort (pre-runId findings/executions, or no GSI-backed global
lookup):** the runId pivot above is a bounded, capped Scan (no runId GSI
exists on either the governance ledger or the executions table — see
`docs/TRACING_RUNBOOK.md`'s "Deferred" note); it degrades to `null` on any
lookup failure rather than propagating an error. Two GSIs (governance
ledger `runId` index; cost-ledger `runId` index) are the deferred follow-up
that would make a *global* "given only a runId, find everything" query
possible without a Scan — not implemented in this pass.

---

# Platform-Health Dashboard + SLO Alarms

Owned by **TelemetryStack** (decision `ab73ae1b`: dashboards + alarms are a
telemetry-stack responsibility, kept out of `backend-stack.ts` to preserve
its resource headroom). One dashboard; per-stack detail dashboards are
deliberately **deferred** — CloudWatch's own drill-down (click a widget →
Metrics console → filter by dimension) already covers that need at the
current traffic scale.

## Dashboard: `citadel-platform-health-${env}`

Six sections, top to bottom (on-call reads the health strip first):

| # | Section | Widgets |
|---|---------|---------|
| 0 | Health strip | 1h SingleValue: workflow failures, AppSync 5XX, max DLQ depth, cost-reconciler windows-reconciled, escalations |
| 1 | API health | AppSync errors/latency/requests; cost + gateway HttpApi 5xx/4xx; published-app APIs via `SEARCH()` |
| 2 | Workflow health | `NodeDurationMs`/`NodeQueueWaitMs` p50/p90 (`SEARCH()`), `NodeFailure` breakdown, `NodeColdStart`, worker/supervisor/fabricator Lambda Errors/Throttles/Duration |
| 3 | Cost & reconciliation | `AbsEstimateDriftPct` (with a 25% SLO annotation), `WindowsReconciled`, `UnmatchedLedgerModels`, `LedgerTokens` vs `MetricTokens`, `TierBActive` |
| 4 | Governance | `OffFrontierEscalations` + an `AlarmStatusWidget` referencing the existing (arbiter-stack-owned) escalation alarm |
| 5 | DLQ / error budget | DLQ depth + oldest-message age (`SEARCH()`, `citadel-*dlq*`), DynamoDB throttles/errors, the platform-health `AlarmStatusWidget` (A1 to A6; the stack has 18 alarms, see below) and the SLO roll-up `AlarmStatusWidget` (the four composite alarms, see below) |

All `Citadel/Workflows` metric-name/namespace/dimension strings are imported
from `backend/src/utils/metrics-constants.ts` — never retyped. That module
was extended for this story to add `METRIC_NODE_DURATION_MS`,
`METRIC_NODE_FAILURE`, and `METRIC_NODE_QUEUE_WAIT_MS`, mirroring the
values already pinned in the Python arbiter tier's
`arbiter/common/metrics_constants.py` (same namespace, both languages write
into it; the TS side just didn't have these three yet). Cross-dimension
**widgets** use `SEARCH()`; cross-dimension **alarms** use CloudWatch
Metrics Insights, because `SEARCH()` results are not alarmable.

## Alarms (18 — all → the existing `citadel-alarms-${env}` topic)

No new SNS topic was created. `BackendStack.alarmTopic` (previously a local
`const`) was promoted to `public readonly` and threaded into
`TelemetryStackProps`, alongside `appSyncApiId` (for the concrete
`GraphQLAPIId` dimension on A3). TelemetryStack already depends on
BackendStack, so this added zero new stack edges.

| # | Alarm name | Metric / expression | Threshold | Period × Eval (datapoints) | `treatMissingData` | Action |
|---|---|---|---|---|---|---|
| A1 | `citadel-workflow-node-failure-${env}` | Metrics Insights `SUM(NodeFailure)` across `WorkflowId`/`AgentId` | ≥ 1 (dev), ≥ 3 (prod), see [per-environment thresholds](#alarm-thresholds-per-environment) | 5m × 3 (1) | `notBreaching` | Trace viewer + DLQ check |
| A2 | `citadel-workflow-queue-wait-${env}` | Metrics Insights `MAX(NodeQueueWaitMs)` | > 30000 ms | 5m × 3 (3) | `notBreaching` | Worker concurrency/throttles |
| A3 | `citadel-appsync-5xx-${env}` | `AWS/AppSync 5XXError` (dim `GraphQLAPIId`) | ≥ 5 in 1 period (dev), ≥ 10 in 2 consecutive periods (prod) | 5m × 1 (1) dev, 5m × 2 (2) prod | `notBreaching` | Resolver logs / X-Ray |
| A4 | `citadel-dlq-not-empty-${env}` (see DLQ-alarm note below) | Math expression: sum of `ApproximateNumberOfMessagesVisible` (Maximum) across the explicit, test-drift-guarded list of every `citadel-*dlq*` queue (CloudWatch rejects an Insights `LIKE` filter at alarm create) | ≥ 1 | 5m × 1 (1) | `notBreaching` | Per-consumer redrive procedure: [runbooks/DLQ_REDRIVE.md](runbooks/DLQ_REDRIVE.md) |
| A5 | `citadel-cost-reconciler-stalled-${env}` | `Citadel/CostReconciler WindowsReconciled` (dim `Environment`) | < 1 | 1h × 3 (3) | **`breaching`** — absence IS the failure | Check reconciler Lambda/schedule |
| A6 | `citadel-cost-drift-high-${env}` | `Citadel/CostReconciler AbsEstimateDriftPct` (dim `Environment`) | > 25% | 1h × 3 (3) | `notBreaching` | Pricing catalog freshness |
| – | `citadel-model-prices-stale-${env}` | `Citadel/CostReconciler ModelPricesRefreshed` (Sum, dim `Environment`), published by the daily model-catalog sync once per run that read the AWS Price List API and wrote the catalog: the number of rows priced | < 1 | 1d × 3 (3) | **`breaching`** — absence IS the failure | Read the price step's reason in the `ModelCatalogSyncFunction` log; see [RUNBOOKS.md](RUNBOOKS.md#citadel-model-prices-stale) |
| A8 | `citadel-role-gate-mode-unresolved-${env}` | Math expression: `FILL(.., 0)` sum of `Citadel/Authz RoleGateModeUnresolved` (Sum, dim `Reason` = `ssm_error` \| `invalid_value` \| `not_configured`) | ≥ 1 | 5m × 1 (1) | `notBreaching` | Parameter exists? Re-put per the role gate section of [RUNBOOKS.md](RUNBOOKS.md#citadel-role-gate-mode-unresolved) |
| – | `citadel-live-membership-mode-unresolved-${env}` | Math expression: `FILL(.., 0)` sum of `Citadel/Authz LiveMembershipModeUnresolved` (Sum, dim `Reason` = `ssm_error` \| `invalid_value` \| `not_configured`) | ≥ 1 | 5m × 1 (1) | `notBreaching` | Parameter exists? Re-put per [RUNBOOKS.md](RUNBOOKS.md#citadel-live-membership-mode-unresolved). The fallback is `shadow`, so a `strict` flip has stopped applying |
| A9 | `citadel-apps-meta-reconciler-${env}` | Math expression: `FILL(.., 0)` sum of `Citadel/Reconciler Refused` and `Citadel/Reconciler Errors` (Sum, dim `Environment`) | ≥ 1 | 6h × 1 (1) | `notBreaching` | Find refused app ids and reason codes in the reconciler log; see [RUNBOOKS.md](RUNBOOKS.md#citadel-apps-meta-reconciler) |
| – | `citadel-deploy-smoke-failed-${env}` | `Citadel/Deploy SmokeFailed` (Maximum, dim `Environment`), published by `deploy.sh` after every post-deploy smoke that ran: 1 failed, 0 passed | ≥ 1 | 5m × 1 (1) | `notBreaching` (no deploy, no datapoint) | Read the failed check names and `deployment-smoke-report.json`; see [RUNBOOKS.md](RUNBOOKS.md#citadel-deploy-smoke-failed) |
| – | `citadel-platform-admin-cross-org-write-${env}` | `Citadel/Authz PlatformAdminCrossOrgAccess` (Sum, dim `Access` = `write`), emitted by `backend/src/utils/platform-admin-audit.ts` when a platform admin changes another organisation's data | ≥ 1 | 5m × 1 (1) | `notBreaching` (no cross-organisation write, no datapoint) | Find the `Site` and both organisations in the `platform_admin_cross_org_access` log lines; see [RUNBOOKS.md](RUNBOOKS.md#citadel-platform-admin-cross-org-write) |
| – | `citadel-release-dispatch-would-block-${env}` | Math expression: `FILL(.., 0)` sum of `Citadel/Workflows ReleaseDispatchWouldBlock` on the mode-only series (Sum, dim `ReleaseDispatchMode` = `shadow` \| `permissive`), emitted by the Supervisor and Step Runner release gate when it dispatches an agent that `strict` would refuse | ≥ 1 | 15m × 1 (1) | `notBreaching` (a gate in `strict` emits `ReleaseDispatchRefused`, a platform with no dispatch emits nothing) | Read the per-`WorkflowId` series, cut releases for the agents that must run, then flip `/citadel/governance/release-gate/<env>`; see [RUNBOOKS.md](RUNBOOKS.md#citadel-release-dispatch-would-block) |
| – | `citadel-separation-of-duties-would-block-${env}` | `Citadel/Authz SeparationOfDutiesWouldBlock` (Sum, no dimension), emitted by `backend/src/utils/separation-of-duties.ts` when an approver who requested an execution specification, or authored a release promoted under strict governance, was allowed because `/citadel/governance/separation-of-duties/<env>` is `shadow` or `permissive` (also published per `Path` = `execution_spec` \| `release_promotion`) | ≥ 1 | 15m × 1 (1) | `notBreaching` (strict emits `SeparationOfDutiesRefused` with no alarm; nobody approving their own work emits nothing) | Read the `separation_of_duties_would_block` log lines and the per-`Path` series, check each organisation has a second approver, then flip the parameter; see [RUNBOOKS.md](RUNBOOKS.md#citadel-separation-of-duties-would-block) and [APPROVAL_GATING.md](APPROVAL_GATING.md#separation-of-duties-for-execution-specifications-and-strict-release-promotions-cit-697) |
| – | `citadel-ledger-write-error-${env}` | `Citadel/Governance LedgerWriteError` (Sum, no dimension), emitted by `backend/src/utils/governance-ledger-writer.ts` on every `LedgerWriteError` (also published per `Scope`) | ≥ 1 | 5m × 1 (1) | `notBreaching` (no failed ledger write, no datapoint) | Find the scope and the underlying error; see [RUNBOOKS.md](RUNBOOKS.md#citadel-ledger-write-error) |

The table lists 15 of the 18 alarms `backend/lib/telemetry-stack.ts` creates. The numbering follows the telemetry stack tests. A7 is `citadel-eval-drift-${env}` and the shared-DLQ alarm `citadel-dlq-not-empty-shared-${env}` has no letter; both are triaged in [RUNBOOKS.md](RUNBOOKS.md). The live-membership alarm (the row without a letter) sits beside A8 for the same reason. `scripts/verify-doc-claims.js` counts the `alarmName` entries in that file and fails when this heading or the README states another number. A8 sits beside A1–A6 because it pages on the fail-closed role gate fallback, which otherwise leaves writes refused with nothing alerting. A9 pages on the scheduled apps-meta reconciler, which returns success even when it refused records or counted errors. The deploy smoke alarm (the second row without a letter) pages on a failed post-deploy smoke, which otherwise reaches only the person who ran `deploy.sh` (the Deploy workflow is disabled). The release-dispatch-would-block alarm (the last row) pages when the release gate, staged in `shadow` under its own parameter, dispatched an agent that `strict` would have refused; it is the signal to read before flipping the gate (CIT-734). The separation-of-duties-would-block alarm (the row after it) pages when an approver who requested an execution specification, or authored a release, was allowed because the rule runs in `shadow` under its own parameter; it is the signal to read before flipping the rule to `strict` (CIT-697). The ledger-write-error alarm (the row after that) pages when a human decision could not be recorded in the governance ledger: the publish, approval or mode change was refused, or, for a registry approval, applied with only its pending row (CIT-698).

**Model price metric.** Each run of `ModelCatalogSyncFunction` (daily) that read the AWS Price List API and wrote the catalog publishes one `ModelPricesRefreshed` datapoint to `Citadel/CostReconciler` (Count, dimension `Environment`): the number of catalog rows priced from the API in that run. A run whose price step failed (API error, empty answer, call cap, time cap, no region) publishes nothing and leaves every price as it was. Only the absence alarms (`citadel-model-prices-stale`, member of the `citadel-slo-cost` roll-up). The function's role may write to that one namespace only (`cloudwatch:namespace` condition in `backend/lib/backend-stack.ts`); the contract constants are in `backend/src/utils/model-price-metrics-constants.ts`.

**Reconciler metrics (A9).** Each run of `ReconcileAppsMetaScheduledFunction` (every 6 hours) publishes `InSync`, `Orphan`, `Refused`, `Errors` and `SkippedNonApp` to the `Citadel/Reconciler` namespace (Count, dimension `Environment`); a run that throws publishes `Errors` = 1 and zeros for the rest. Only `Refused` and `Errors` alarm. The function's role may write to that one namespace only (`cloudwatch:namespace` condition). The alarm period is one run, so a synthetic datapoint takes up to 6 hours to move the alarm.

**Deploy smoke metric.** `deploy.sh` publishes one datapoint of `Citadel/Deploy` `SmokeFailed` (Count, dimension `Environment`) after every post-deploy smoke that ran: 1 when the smoke step failed (a failed check, a timeout, a missing stack output, or fixtures not configured outside `dev` and `test`), 0 when it passed. A skipped smoke and `--dry-run` publish no `SmokeFailed`. The publish is best effort and never changes the smoke result or the exit code, and the deploying principal needs `cloudwatch:PutMetricData` for that namespace ([DEPLOYMENT.md](DEPLOYMENT.md#smoke-result-metric)). The namespace and metric name are pinned between `deploy.sh` and `backend/src/utils/metrics-constants.ts` by `backend/test/telemetry-stack-deploy-smoke-alarm.test.ts`. The alarm period is 5 minutes and it returns to OK on its own, so an OK state does not show that the last deploy was verified; the manifest's `smoke` field does. The first datapoint of an environment appears on its next deploy that runs the smoke. `deploy.sh` also publishes `Citadel/Deploy` `SmokeSkipped` (Count, dimension `Environment`) once per deploy whose smoke was skipped or ran: 1 when the smoke was skipped because `SMOKE_USERNAME`, `SMOKE_PASSWORD`, `SMOKE_PROJECT_ID` or `SMOKE_ECHO_WORKFLOW_ID` was unset (only `dev` and `test` skip), 0 when the smoke ran (passed or failed). Fixtures missing in any other environment publish `SmokeFailed` 1 and no `SmokeSkipped`. No alarm reads it, and it is not part of the alarm table; it shows that a quiet `SmokeFailed` means no smoke ran. The same best-effort rule and the same `cloudwatch:PutMetricData` permission apply, and `--dry-run` publishes nothing ([RUNBOOKS.md](RUNBOOKS.md#a-skipped-smoke-citadel-deploy-smokeskipped)).

**Projection orphan sweep.** The registry sends no delete signal that `registry-sync` handles (the GA "Registry Record State changed to <State>" detail-types have no deleted state), so a record deleted in the registry leaves its row in the agents or tools table. The `deleteToolConfig` mutation removes the tool's row and its `decision#` row before it deletes the registry record, and reports failure without deleting the record when a row delete fails; the sweep covers records deleted by other means. The same scheduled function sweeps those rows after the apps-meta run and publishes `ProjectionOrphanAgents`, `ProjectionOrphanTools`, `ProjectionOrphanDeleted`, `ProjectionOrphanRefused` and `ProjectionSweepErrors` to `Citadel/Reconciler` (Count, dimension `Environment`). It is a dry run by default: it counts and logs `would delete` lines, and `ProjectionOrphanDeleted` stays 0. Deploy with `-c projectionOrphanSweepApply=true` to delete; that is also the only setting that grants the role `dynamodb:DeleteItem`. A row is deleted only when it is a projection row keyed by its own record id, its record is absent from a registry listing made after the table scan, and its `projectedAt` is unchanged. An empty listing, or more than 25 orphans in one run, is refused (`ProjectionOrphanRefused`) rather than deleted. No alarm watches these metrics yet.

**DLQ-alarm note (A4):** the shared async-DLQ change (branch
`feat/eventbridge-shared-dlqs`, unmerged as of 2026-08-31) adds seven
per-stack Lambda async DLQs (`citadel-<stack>-async-dlq-${env}`) and splits
DLQ coverage into two alarms to stay under CloudWatch's metric-math operand
limit: `citadel-dlq-not-empty-${env}` keeps the seven pre-existing
work/stream/notifier DLQs, and a new `citadel-dlq-not-empty-shared-${env}`
covers the seven shared async DLQs — both action the same alarm topic. The
same change replaces the hand-maintained mirror-list drift guard with a
structural scan (`backend/lib/__tests__/dlq-coverage-structural.test.ts`)
that discovers every DLQ from the synthesized templates and fails if any is
unalarmed. Triage and redrive for both alarms:
[runbooks/DLQ_REDRIVE.md](runbooks/DLQ_REDRIVE.md).

**Governance mode alarm (ArbiterStack).** When the governance enforcement
mode cannot be read from SSM, both the Python and TypeScript readers fail
closed to the last-known-good mode, else `strict`, and emit
`Citadel/Workflows` `GovernanceModeUnresolved` (dimension `Reason` =
`environment_unset` | `ssm_error` | `invalid_value` | `org_read_error` |
`cutoff_missing`; the last is a `shadow` or `strict` mode with no usable
`effective_at`, see [RUNBOOKS.md](RUNBOOKS.md#governance-cutoff-missing)).
`citadel-governance-mode-unresolved-${env}` sums the five series and alarms
on Sum > 0 over 5 minutes (`notBreaching` on missing data), routed through
the same alarm topic as the other ArbiterStack alarms.

Every alarm threshold is a **starting point**, not a calibrated value; A1–A4
read theirs from the per-environment settings below, the others are still
dev-calibrated constants in `telemetry-stack.ts`. The existing `OffFrontierEscalations`
alarm (arbiter-stack) and the backend-stack Lambda error/throttle alarms are
retained unchanged — they are surfaced on the dashboard, not re-created here.

## Alarm thresholds per environment

The thresholds of A1–A4 and the shared-DLQ alarm are per-environment settings
in `backend/lib/alarm-thresholds.ts` (CIT-565), chosen by environment name at
synth time. They used to be dev-calibrated numbers inlined next to each alarm,
so production ran the dev numbers.

| Profile | A1 node failures per 5m | A2 queue wait (ms) | A3 AppSync 5XX per 5m | A4 DLQ messages | Periods (datapoints) A1 / A2 / A3 / A4 |
|---|---|---|---|---|---|
| dev | 1 | 30000 | 5 | 1 | 3 (1) / 3 (3) / 1 (1) / 1 (1) |
| prod | 3 | 30000 | 10 | 1 | 3 (1) / 3 (3) / 2 (2) / 1 (1) |

- **Which environment gets which.** `prod`: `staging`, and `prod`, `production`
  or `prd` on their own or followed by `-`, `_`, `.` or a digit and more
  (`prod-eu`, `prd1`). `dev`: everything else (`dev`, `test`, a PR stack, a
  sandbox). A name that only starts with those letters (`product-demo`) is not
  production. `ALARM_THRESHOLD_PROFILE=dev|prod` at synth time forces a profile
  for any environment, for example a load-test environment that should alarm
  like production; any other value fails the synth.
- **Why the prod set differs.** A single failed node, or a lone 5XX burst, is
  expected noise at production volume and should not page an on-call, so the
  node-failure count rises to 3 and A3 must breach in two consecutive 5 minute
  periods at 10. The queue-wait bound (30 s) and "any message in a DLQ" are
  user-visible or lost-work conditions and stay the same.
- **They are defaults, not calibrated values.** The prod numbers are reasoned
  starting points chosen before real traffic existed. Calibrate them with the
  procedure below and record the change as an ADR.
- **Changing a number** means changing `backend/lib/alarm-thresholds.ts`, this
  table and `backend/test/alarm-thresholds.test.ts` together; the test fails
  if the code and this table disagree, and `backend/test/telemetry-stack.test.ts`
  checks the synthesized alarms of a dev and a prod environment against the
  same sets.

The decision behind these numbers and the recalibration rule are recorded in
[adr/0001-per-environment-alarm-thresholds.md](adr/0001-per-environment-alarm-thresholds.md).
A 14 day baseline of the dev environment is in
[ALARM_THRESHOLD_BASELINE.md](ALARM_THRESHOLD_BASELINE.md); it is too thin to
change any threshold, so the numbers above stand.

Still not done: the baseline on pilot or production traffic, and composite
alarms that page. The composites below only roll up state. Paging on a
composite needs a second SNS topic that separates paging from ticketing.

## SLO composite alarms and SLO table

Four composite alarms group the SLO alarms per subsystem. Each is in ALARM
while any member is, shows on the dashboard under "SLO roll-up per subsystem",
and has no action: every member already notifies the `citadel-alarms-${env}`
topic. Membership lives in `backend/lib/slo-subsystems.ts`, and
`backend/test/telemetry-slo-composite-alarms.test.ts` fails when a composite
names an alarm that does not exist, when an alarm belongs to no composite or to
two, or when the composites gain a cdk-nag finding. Triage:
[RUNBOOKS.md](RUNBOOKS.md#citadel-slo-subsystem-alarms).

The table records what each SLO alarm measures and the line at which the SLO
counts as breached. The lines are the alarm thresholds, which are starting
points (see above), not availability targets: no target such as "99.9% of
periods" has been set, because there is no production traffic to set one from.
The last column is the 14 day dev observation from
[ALARM_THRESHOLD_BASELINE.md](ALARM_THRESHOLD_BASELINE.md).

| Subsystem composite | Alarm | What it measures | Breached when (dev / prod) | 14 day dev observation |
|---|---|---|---|---|
| `citadel-slo-workflow-${env}` | A1 `citadel-workflow-node-failure` | Terminal workflow node failures per 5 minutes | ≥ 1 / ≥ 3, in any 1 of 3 periods | 1 failure |
| | A2 `citadel-workflow-queue-wait` | Longest dispatch-to-worker-start wait per 5 minutes | > 30 s, 3 of 3 periods | maximum 3.4 s, 2 periods with data |
| | A4 `citadel-dlq-not-empty` | Messages visible in the 7 work, stream and notifier DLQs | ≥ 1 | 47.5% of periods, longest run 6.6 days |
| | A4b `citadel-dlq-not-empty-shared` | Messages visible in the 7 shared async DLQs | ≥ 1 | 25.5% of periods, longest run 3.6 days |
| `citadel-slo-api-${env}` | A3 `citadel-appsync-5xx` | AppSync 5XX responses per 5 minutes | ≥ 5 in 1 period / ≥ 10 in 2 of 2 periods | 0 |
| | A9 `citadel-apps-meta-reconciler` | Records refused or errors in a 6 hour reconciler run | ≥ 1 | 31 across 7 runs |
| | `citadel-provisioner-role-sweeper` | Orphaned provisioner roles the hourly sweeper could not delete, or a failed role listing | ≥ 1 in 1 hour | not observed |
| | `citadel-deploy-smoke-failed` | Post-deploy smoke result published by `deploy.sh` (1 failed, 0 passed) | ≥ 1 in 5 minutes | not observed (alarm added after the observation window) |
| `citadel-slo-cost-${env}` | A5 `citadel-cost-reconciler-stalled` | Reconciliation windows per hour (missing data breaches) | < 1, 3 of 3 hours | 0 stalled hours |
| | A6 `citadel-cost-drift-high` | Hourly maximum absolute estimate drift | > 25%, 3 of 3 hours | 1 datapoint, 0% |
| `citadel-slo-governance-${env}` | A7 `citadel-eval-drift` | Hourly maximum eval drift delta | > 0.15, 3 of 3 hours | no datapoints |
| | A8 `citadel-role-gate-mode-unresolved` | Role gate mode reads that fell back | ≥ 1 | 0 |
| | `citadel-live-membership-mode-unresolved` | Live-membership mode reads that fell back | ≥ 1 | not observed (alarm added after the observation window) |
| | `citadel-platform-admin-cross-org-write` | Platform-admin writes on another organisation's data | ≥ 1 in 5 minutes | not observed (alarm added after the observation window) |
| | `citadel-separation-of-duties-would-block` | Approvals by the requester that strict would refuse, while the rule is in shadow | ≥ 1 in 15 minutes | not observed (alarm added after the observation window) |

## The dashboard's System Health card (CIT-849)

The card on the Dashboard page shows what the platform reports, row by row. No
row renders a constant, a weight or a computed percentage. A row shows a figure
read from the data the caller was served, or one of these states: a skeleton
while it loads, `Unavailable` with Retry when the call failed (the card never
falls back to the last good value), an empty text when the list is empty, or
`Not available` when this caller has no source for the row.

| Row | Reads | Who sees a figure |
|---|---|---|
| Agents | agents in the `active` state, of the agents listed (`listAgentConfigs`) | every user, for the agents the list serves them |
| Workflows | workflows in the `PUBLISHED` status, of the workflows listed (`listWorkflows`) | every user, for their organisation |
| Integrations | integrations in the `CONNECTED` status, of those listed (`listIntegrations`), and those in `CONNECTION_FAILED` | every user, for their organisation |
| Infrastructure | data stores in the `CONNECTED` status, of those listed (`listDataStores`), and those in `ERROR` | every user, for their organisation |
| Queues | the dead-letter queue alarms (`getPlatformAlarms`); only alarms that are not OK are named | administrators; the row is hidden from everyone else |
| Overall Health | every alarm `getPlatformAlarms` returns: how many are in OK, and `Healthy`, `Not reporting` (an alarm with no data) or `Alarm` | administrators; others see `Not available` |
| Security Status | the alarms of the `governance` subsystem (see the table above): `All Clear`, `Not reporting` or `Warning` | administrators; others see `Not available` |

`getPlatformAlarms` is admin only (group `admin`) and read-only. It returns each
alarm's `subsystem` (the id from `backend/lib/slo-subsystems.ts`, or null for an
alarm no subsystem lists, such as the per-queue DLQ alarms) and reads
`DescribeAlarms` to the last page, so a long alarm list is not cut at 50. If a
page fails, the answer is `configured: false`, which the card shows as
`Not available`, never a shorter list. The platform check function is invoked
with IAM only and has no API the console can call, so the card does not read it.

## Tuning path (binding procedure, not a one-time calibration)

1. Run for **2 weeks** against real (or representative staging) traffic.
2. Pull p90/p99 of `NodeDurationMs`, `NodeQueueWaitMs`, and the AppSync 5XX
   rate from CloudWatch for that window.
3. Set each threshold to `baseline × agreed-multiplier` (multiplier decided
   per-alarm, not a single global constant — e.g. queue-wait tolerates less
   headroom than cost-drift).
4. Record the change as an ADR referencing the baseline data pulled in step 2.

No threshold shipped in this change is final; treat the numbers in the table
above as placeholders that unblock dev/staging sign-off.

## Fault-injection acceptance procedure

**Unit level** (`backend/lib/__tests__/telemetry-stack.test.ts`): `Template`
assertions per alarm — name, threshold, comparison operator, evaluation
periods, datapoints-to-alarm, `treatMissingData`, and that `AlarmActions`
resolves to the shared alarm topic — plus dashboard-body assertions for the
four cross-stack namespaces and all six section titles. These are the
primary, CI-enforced proof that each alarm is wired correctly.

**Operational** (manual, one-time-per-environment sign-off — supplements,
does not replace, the unit assertions above):

**Prerequisite — configure alarm delivery first.** The alarms publish to
the `citadel-alarms-${env}` SNS topic, but no human subscriber exists unless
`ALARM_DELIVERY` (one of `email | slack | none`, in `backend/.env`) was set
when the environment was deployed — see `backend/.env.example` for the full
explanation, including the one-time Slack/Chatbot OAuth console step. Without
that configuration the alarms fire into a topic with no subscriber: the state
transition and the SNS publish still succeed, and nobody is notified. For
`email` mode, delivery also requires the recipient to click the confirmation
link SNS sends — a `PendingConfirmation` subscription looks present in the
console but delivers nothing. Verify both before proceeding:

```bash
TOPIC_ARN=$(aws sns list-topics --region "$REGION" \
  --query "Topics[?ends_with(TopicArn, ':citadel-alarms-${ENV}')].TopicArn" --output text)
aws sns list-subscriptions-by-topic --topic-arn "$TOPIC_ARN" --region "$REGION" \
  --query 'Subscriptions[].[Endpoint,SubscriptionArn]' --output table
# At least one subscription must be listed, AND its SubscriptionArn must be a
# real ARN. "PendingConfirmation" means the email confirmation link was never
# clicked — that subscription is silently equivalent to no subscription.
```

Datapoint alarms (A1–A4, A6, A8, A9) — publish a synthetic datapoint and confirm the
alarm actually fires:

```bash
aws cloudwatch put-metric-data --namespace Citadel/Workflows \
  --metric-name NodeFailure --unit Count --value 1 \
  --dimensions WorkflowId=inject-test,AgentId=inject-test --region "$REGION"
# wait ~5-15 min for the eval window, then:
aws cloudwatch describe-alarms --alarm-names "citadel-workflow-node-failure-${ENV}" \
  --query 'MetricAlarms[0].StateValue' --output text   # expect: ALARM
```

Absence-based alarm (A5) cannot be forced by adding data — either wait 3h
with the reconciler schedule disabled, or (faster, and this also proves the
SNS wiring for every alarm including the datapoint ones) force the state
directly:

```bash
aws cloudwatch set-alarm-state --alarm-name "citadel-cost-reconciler-stalled-${ENV}" \
  --state-value ALARM --state-reason "fault-injection wiring test" --region "$REGION"
# confirm the configured destination (ALARM_DELIVERY email/Slack — see
# prerequisite above) received the notification; if nothing arrives, re-check
# the subscription exists and is not PendingConfirmation, then:
aws cloudwatch set-alarm-state --alarm-name "citadel-cost-reconciler-stalled-${ENV}" \
  --state-value OK --state-reason "reset" --region "$REGION"
```

`put-metric-data` proves the metric → threshold path for datapoint alarms;
`set-alarm-state` proves the alarm → SNS → subscriber path for every alarm,
including the absence-based one — but only if a delivery destination is
configured and confirmed (the prerequisite above). SNS accepts the publish
even with zero subscriptions, so an alarm can reach ALARM state "successfully"
while notifying no one. Both checks, run against a configured destination, are
required before signing off a new environment's alarm wiring.
