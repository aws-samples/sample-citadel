# Citadel Alarm Runbooks

> **Last verified against code:** 2026-12-04, for file references only. `scripts/verify-doc-claims.js` checks in CI that every repository path this document cites exists. Behaviour claims were last read against the code when the section that makes them last changed.

This document is the triage entry point for every CloudWatch alarm Citadel deploys. Alarm descriptions link here by anchor. During an incident, open the alarm in the CloudWatch console, read its name without the trailing environment suffix, jump to the matching section below, and work through Symptom, First checks, Likely causes, Remediation and Escalation in order. Procedures that already have a dedicated runbook (DLQ redrive, release and rollback, governance mode rollout, trace propagation) are linked, not repeated. All alarms notify the `citadel-alarms` SNS topic unless a section says otherwise; confirm the topic has a subscription before assuming a page went out (see [DLQ_REDRIVE.md section 6](runbooks/DLQ_REDRIVE.md#6-sns-last-mile--the-alarm-may-be-paging-nobody)). Alarm state for the telemetry alarms is also visible on the `citadel-platform-health` dashboard and through the `getPlatformAlarms` GraphQL query.

Unless stated otherwise, every alarm uses a 5 minute period, one evaluation period, and treats missing data as not breaching. Lambda error and throttle metrics are summed per period; SQS depth and DynamoDB throttles use the CDK default statistics (Maximum and Sum respectively).

## Table of contents

Arbiter

- [citadel-step-runner-errors](#citadel-step-runner-errors)
- [citadel-workflow-timeout-watchdog-errors](#citadel-workflow-timeout-watchdog-errors)
- [citadel-worker-dlq-depth](#citadel-worker-dlq-depth)
- [citadel-stalled-orchestrations](#citadel-stalled-orchestrations)
- [citadel-supervisor-watchdog-errors](#citadel-supervisor-watchdog-errors)
- [citadel-ledger-export-lag](#citadel-ledger-export-lag)
- [citadel-ledger-export-errors](#citadel-ledger-export-errors)
- [citadel-cap-mail-bounce-rate](#citadel-cap-mail-bounce-rate)
- [citadel-supervisor-errors](#citadel-supervisor-errors)
- [citadel-fabricator-errors](#citadel-fabricator-errors)
- [citadel-eval-judge-errors](#citadel-eval-judge-errors)
- [citadel-fabricator-stale-pending-claim](#citadel-fabricator-stale-pending-claim)
- [citadel-governance-mode-unresolved](#citadel-governance-mode-unresolved)
- [citadel-worker-errors](#citadel-worker-errors)
- [citadel-agent-runner-failures](#citadel-agent-runner-failures)
- [citadel-agent-runner-throttles](#citadel-agent-runner-throttles)
- [citadel-offfrontier-escalations](#citadel-offfrontier-escalations)

Backend

- [citadel-workflow-fanout-publish-failure](#citadel-workflow-fanout-publish-failure)
- [citadel-\<Function\>-errors (shared)](#citadel-function-errors)
- [citadel-\<Function\>-throttles (shared)](#citadel-function-throttles)
- [citadel-\<Table\>-read-throttles (shared)](#citadel-table-read-throttles)
- [citadel-appsync-4xx](#citadel-appsync-4xx)

Governance

- [citadel-governance-notifier-outcome-write-failure](#citadel-governance-notifier-outcome-write-failure)
- [citadel-auto-rollback-finding-write-failure](#citadel-auto-rollback-finding-write-failure)

Projects

- [citadel-ProjectResolver-errors](#citadel-projectresolver-errors)
- [citadel-ProjectResolver-throttles](#citadel-projectresolver-throttles)

Telemetry

- [citadel-eval-drift](#citadel-eval-drift)
- [citadel-workflow-node-failure](#citadel-workflow-node-failure)
- [citadel-workflow-queue-wait](#citadel-workflow-queue-wait)
- [citadel-appsync-5xx](#citadel-appsync-5xx)
- [citadel-dlq-not-empty](#citadel-dlq-not-empty)
- [citadel-dlq-not-empty-shared](#citadel-dlq-not-empty-shared)
- [citadel-cost-reconciler-stalled](#citadel-cost-reconciler-stalled)
- [citadel-cost-drift-high](#citadel-cost-drift-high)
- [citadel-model-prices-stale](#citadel-model-prices-stale)
- [citadel-role-gate-mode-unresolved](#citadel-role-gate-mode-unresolved)
- [citadel-live-membership-mode-unresolved](#citadel-live-membership-mode-unresolved)
- [citadel-platform-admin-cross-org-write](#citadel-platform-admin-cross-org-write)
- [citadel-release-dispatch-would-block](#citadel-release-dispatch-would-block)
- [citadel-separation-of-duties-would-block](#citadel-separation-of-duties-would-block)
- [citadel-ledger-write-error](#citadel-ledger-write-error)
- [citadel-apps-meta-reconciler](#citadel-apps-meta-reconciler)
- [citadel-provisioner-role-sweeper](#citadel-provisioner-role-sweeper)
- [citadel-deploy-smoke-failed](#citadel-deploy-smoke-failed)
- [citadel-slo-\<subsystem\> (composite roll-ups)](#citadel-slo-subsystem-alarms)

Procedures

- [Role gate: flip to strict, roll back and metrics](#role-gate-strict-flip)
- [Mode parameters after a deploy](#mode-parameters-after-deploy)
- [S3 datastore bucket tag scan](#s3-datastore-bucket-tag-scan)
- [Worker-state ttl backfill](#worker-state-ttl-backfill)
- [Binding unbound agent code](#binding-unbound-agent-code)
- [Binding an agent by hand](#binding-an-agent-by-hand)
- [Platform check (deploy verification under the strict live-membership mode)](#platform-check)
- [Set up the cap-mail sender](#cap-mail-sender-setup)
- [Stack in ROLLBACK_COMPLETE or DELETE_FAILED](#failed-stack-delete)

## Shared Lambda error triage

Several alarms below watch `AWS/Lambda Errors` for one function. Use this query in CloudWatch Logs Insights against the function's log group (`/aws/lambda/<function name>`; the function name is the `FunctionName` dimension on the alarm) and then return to the alarm's section:

```
fields @timestamp, @requestId, @message
| filter @message like /(?i)error|exception|traceback|task timed out/
| sort @timestamp desc
| limit 50
```

To separate timeouts and memory exhaustion from code errors:

```
filter @type = "REPORT"
| stats count(*) as invocations, max(@duration) as maxMs, max(@maxMemoryUsed) as maxMem by bin(5m)
```

Record the first failing `@requestId`, the exception type, and whether a deploy happened in the preceding hour.

<a id="citadel-step-runner-errors"></a>

## citadel-step-runner-errors

Deployed only when the arbiter stack receives the workflows table, executions table and AppSync endpoint.

**Symptom.** The Step Runner Lambda (the DAG workflow engine) reported 3 or more invocation errors in a 5 minute period. Workflow executions are stalling or finishing in a failed state.

**First checks.**

1. Run the shared Lambda error query against the Step Runner function's log group. Look for the `executionId` and node name in the structured log fields.
2. In the console, open the executions table and filter for executions whose status is `RUNNING` with a stale `updatedAt`, or `FAILED` in the last 15 minutes.
3. Open one failing execution in the trace viewer (`/traces/by-execution`) to see which node the engine was scheduling when it failed.
4. Check whether [citadel-workflow-node-failure](#citadel-workflow-node-failure) or [citadel-worker-dlq-depth](#citadel-worker-dlq-depth) fired at the same time.

**Likely causes.**

- A worker returned a payload the engine cannot parse (schema change between worker and engine).
- DynamoDB conditional-write failures from optimistic locking under a retry storm.
- The AppSync progress publish failing and the error propagating instead of being swallowed.
- A recent deploy of the arbiter stack.

**Remediation.**

1. If the error started at a deploy boundary, roll the arbiter stack back following [RELEASE_RUNBOOK.md section 13](RELEASE_RUNBOOK.md#13-rollback-distinct-operation--not-built-here) and section 14.
2. If one execution is poisoning retries, mark it failed through the admin UI so the engine stops rescheduling it.
3. If messages reached the worker DLQ, redrive with [runbooks/DLQ_REDRIVE.md](runbooks/DLQ_REDRIVE.md) after the fix is deployed.
4. Confirm the alarm returns to OK within two periods after the fix.

**Escalation.** Record the failing `executionId`s, the first failing request id, and the deploy that preceded the failures in the incident channel. The platform on-call engineer owns triage; the arbiter service owner decides whether to roll back or hotfix.

<a id="citadel-workflow-timeout-watchdog-errors"></a>

## citadel-workflow-timeout-watchdog-errors

Deployed only when the arbiter stack receives the workflows table, executions table and AppSync endpoint.

**Symptom.** The workflow timeout watchdog Lambda, which runs every 5 minutes and times out stuck executions, errored at least once in a period. Because it runs once per period, a single error means the sweep was skipped, and stuck executions will not be reaped.

**First checks.**

1. Run the shared Lambda error query against the watchdog function's log group.
2. Check the EventBridge schedule rule for the watchdog is enabled and shows a recent successful invocation.
3. Scan the executions table for `RUNNING` rows older than the configured timeout; those are the executions the watchdog should have closed.

**Likely causes.**

- A scan or query on the executions table was throttled or exceeded the Lambda timeout because of table growth.
- IAM drift removed the watchdog's write permission on the executions table or its AppSync publish permission.
- A malformed execution row (missing timestamp) made the sweep throw.

**Remediation.**

1. Fix or quarantine the malformed row if the log identifies one.
2. If the sweep runs out of time, raise the function timeout or page the query; deploy through the normal release path ([RELEASE_RUNBOOK.md](RELEASE_RUNBOOK.md)).
3. Manually close any executions that are past their timeout so users see a terminal state.

**Escalation.** Record how many executions were left stuck and for how long. The platform on-call engineer triages; the arbiter service owner approves manual state changes to executions.

<a id="citadel-worker-dlq-depth"></a>

## citadel-worker-dlq-depth

**Symptom.** The `citadel-worker-agent-dlq` queue holds at least one visible message. A worker agent invocation exhausted its retries and the event was parked.

**First checks.**

1. Open the queue in the SQS console and poll for messages (do not delete). Read the raw event envelope to identify the `executionId`, node and `runId`.
2. Run the shared Lambda error query against the worker agent wrapper function's log group for the matching `runId`.
3. Check whether [citadel-worker-errors](#citadel-worker-errors) and [citadel-workflow-node-failure](#citadel-workflow-node-failure) fired together; they usually do.

**Likely causes.**

- A worker tool call failed persistently (downstream API down, bad credentials, Bedrock throttling).
- The worker payload exceeded a size limit.
- A code bug in a worker or in the wrapper's result serialization.

**Remediation.** Follow [runbooks/DLQ_REDRIVE.md](runbooks/DLQ_REDRIVE.md): identify the owning consumer from the envelope (section 2), consult the worker row in the per-consumer redrive matrix (section 3), fix the cause, then redrive (section 4) and verify (section 5). Do not redrive before the cause is fixed; the message will return.

**Escalation.** Record the message count, the affected execution ids, and the redrive decision (redrive, discard, or hold) with the reason. The platform on-call engineer decides on redrive for SAFE consumers; NEEDS-RECONCILE rows require the arbiter service owner's approval.

<a id="citadel-stalled-orchestrations"></a>

## citadel-stalled-orchestrations

**Symptom.** `Citadel/Arbiter StalledOrchestrations` (dimension `Component=SupervisorWatchdog`) was 1 or more in a 5 minute period. The supervisor watchdog failed at least one orchestration that could no longer finish, and sent its caller a `task.response` with `status: failed`. Two causes produce the metric:

- **`OrchestrationStalled`.** A tracking row in `citadel-worker-state-<env>` still had a node at `false` after `SUPERVISOR_STALL_TIMEOUT_SECONDS` (default 3600). A worker message dead-lettered, or its `task.completion` event was lost.
- **`ApprovalTimeout`.** An orchestration parked `awaiting_approval` (only when `APPROVAL_GATE_ENABLED=true`) passed the request's `expiresAt` (request time plus `APPROVAL_TIMEOUT_SECONDS`, default 86400, at most 6 days) with no decision. Nobody authorised the escalated call, so the watchdog fails the orchestration and stamps the request `denied` by `system:approval_timeout`. This is an expected business outcome, not a fault: look at `SupervisorApprovalDecided` (`Decision=expired`) and `SupervisorApprovalWaitSeconds`, and at who was meant to decide it (Governance, Escalations, "Awaiting approval"). A decision that arrives afterwards is ignored and counted in `SupervisorApprovalLateDecision`.

The orchestration row in `citadel-agent-orchestration-<env>` now has `status = failed`, `error.type`, `stalledAt` and, for `OrchestrationStalled`, `stalledNodes`. A `task.completion` that arrives later is ignored (logged as `task.completion ignored`), so the caller does not get a second answer.

**First checks.**

1. Search the watchdog's log group (`OrchestrationWatchdogFunction`) for `supervisor watchdog: failed` to get the orchestration ids and open nodes.
2. Read each orchestration row: `error.type`, `stalledNodes`, `orgId`, `runId`. A row without `orgId` was failed but the caller could not be told (no tenancy); the log says `no orgId`.
3. For `OrchestrationStalled`, check whether [citadel-worker-dlq-depth](#citadel-worker-dlq-depth) or [citadel-worker-errors](#citadel-worker-errors) fired for the same window, and look for the node's message in the worker DLQ.
4. For `ApprovalTimeout`, find the approval request on the row (`approvalRequest`) and who it was addressed to.

**Likely causes.**

- A worker tool failed persistently and the message exhausted its retries (the DLQ holds it).
- The worker Lambda timed out or was throttled before it posted `task.completion`.
- An EventBridge delivery to the supervisor failed and landed in the arbiter async DLQ ([runbooks/DLQ_REDRIVE.md](runbooks/DLQ_REDRIVE.md)).
- An approval request nobody was notified about, or an approver who did not act in time.

**Remediation.**

1. Fix the cause named by the worker logs first. The caller was already told the task failed and can resubmit.
2. Do not redrive a dead-lettered worker message for an orchestration the watchdog already failed: the late completion is dropped by design, so the redrive only repeats the worker's side effects. Discard it, or resubmit the task.
3. If the stall window is too short for a legitimately slow agent, raise `SUPERVISOR_STALL_TIMEOUT_SECONDS` on the watchdog function (keep it well under the 7 day tracking-row TTL) rather than silencing the alarm.

**Escalation.** Record the orchestration ids, the error type, the node names and the org. The platform on-call engineer triages; the owning team of the failing agent or tool fixes it; the arbiter service owner decides on any manual resubmission for an affected tenant.

<a id="citadel-supervisor-watchdog-errors"></a>

## citadel-supervisor-watchdog-errors

**Symptom.** The supervisor watchdog Lambda, which runs every 5 minutes, errored at least once in a period. A sweep ran, or part of it did: the handler finishes every row it can and re-raises at the end when any row failed, so some stuck orchestrations may not have been failed yet. Every write is conditional, so the next sweep is safe.

**First checks.**

1. Run the shared Lambda error query against `OrchestrationWatchdogFunction`'s log group; the message is `supervisor watchdog: N row(s) failed` followed by a stack trace per row.
2. Check the EventBridge rule `citadel-supervisor-watchdog-<env>` is enabled.
3. A `put_events` failure means the orchestration was failed but its caller was not told; the row has `stalledAt` and `error`.

**Likely causes.**

- IAM drift removed the watchdog's grants on the worker-state or orchestration table, or on the event bus.
- DynamoDB throttling, or a tracking-table scan that outgrew the Lambda timeout.
- The orchestration table's `status-index` is missing or still `CREATING`, or the function lost `dynamodb:Query` on `<orchestration table ARN>/index/status-index`; the parked-orchestration sweep is skipped with a warning while the index is missing or `CREATING`, and fails on every run when the grant is missing.
- `WATCHDOG_TRACKING_TABLE`, `WATCHDOG_ORCHESTRATION_TABLE` or `EVENT_BUS_NAME` missing from the function environment after a deploy.

**Remediation.**

1. Restore the grant or environment variable through the normal release path ([RELEASE_RUNBOOK.md](RELEASE_RUNBOOK.md)).
2. The parked-orchestration sweep is a Query on the orchestration table's sparse, keys-only `status-index` (partition key `status`, sort key `instance`), followed by one `GetItem` per parked row, so its cost follows the number of parked orchestrations and not the table size. Only the tracking-table sweep is still a scan: if that scan times out, raise the function timeout. Tracking rows written since PR #822 expire after 7 days through the table TTL, so growth is bounded; rows written before it have no `ttl` until the [worker-state ttl backfill](#worker-state-ttl-backfill) has run in that environment. The Scan itself is a recorded, accepted deviation with a review date ([ADR 0004](adr/0004-watchdog-tracking-table-scan.md)). Orchestrations parked before the index was deployed are indexed by DynamoDB's GSI backfill, so no overlap period or fallback scan is needed; while the index is missing or still backfilling after the deploy, DynamoDB refuses the Query and the parked sweep is skipped with a warning (`skipping the parked sweep for this run`), without raising, so this alarm does not fire for it; the tracking-table sweep runs first and still fails stalled workflows, and the parked sweep resumes once the index is `ACTIVE`.
3. For an orchestration failed without notification, resubmit on the caller's behalf or tell the caller; the failed row is the record.

**Escalation.** Record how many sweeps failed and how long stuck orchestrations went unreaped. The platform on-call engineer triages; the arbiter service owner approves manual edits to orchestration rows.

<a id="citadel-ledger-export-lag"></a>

## citadel-ledger-export-lag

**Symptom.** `Citadel/Arbiter LedgerExportLagSeconds` (dimension `Component=LedgerExport`) was above 36 hours for four 6 hour periods in a row (state `ALARM`), or the alarm went to `INSUFFICIENT_DATA` after it had been `OK` (the exporter stopped reporting). The scheduled ledger export copies every row inserted into `citadel-governance-ledger-<env>` to the `citadel-ledger-export-<env>-<account>-<region>` bucket. Every run emits the metric: the time since the end of the newest completed export, or, until the first export completes, the time since the exporter's first run (the first run stores that time once, as `firstRunAt` in the state parameter, with a create-only write, and emits 0; `firstRunAt` stays null on an environment whose first export completed before CIT-638, where the watermark dates the lag). A first full export that never completes therefore makes the lag grow until the alarm fires. Ledger rows expire from the table after the retention window (`LEDGER_RETENTION_DAYS`, 365 days by default and never less than 30), so an export that stays down for weeks puts audit rows at risk of being lost.

**Alarm states.** The alarm treats missing data as missing, and the same notification topic is attached to its `ALARM` and `INSUFFICIENT_DATA` actions.

- `ALARM`: the lag stayed above 36 hours for four 6 hour periods.
- `INSUFFICIENT_DATA` after the alarm has been `OK`: the exporter stopped reporting (stalled or disabled). Triage it like `ALARM`.
- `INSUFFICIENT_DATA` on a new environment: expected until the first scheduled run, up to 6 hours after the schedule rule is created. No notification was observed for it. Test evidence, 2026-12-06 (dev): an alarm of this shape (6 hour period, 4 of 4, threshold 129600, missing data treated as missing, one SNS topic as its `ALARM` and `INSUFFICIENT_DATA` action) on a metric that was never emitted stayed in its initial `INSUFFICIENT_DATA` state for the 6 minutes it was watched, with no state update, no action in its history and no SNS publish. After a manual `OK` state it returned to `INSUFFICIENT_DATA`, ran the action and published once. The window was 6 minutes; this is an observation, not documented CloudWatch behaviour.
- Go-live check: the alarm is `OK` after the first scheduled run.

**First checks.**

1. Open the `LedgerExportFunction` log group. Each run logs `ledger export: started ...`, `... still in progress`, `... completed` or `... ended FAILED (<code>)`.
2. Check the EventBridge rule `citadel-ledger-export-<env>` is enabled and has recent invocations. `INSUFFICIENT_DATA` after `OK` usually means the rule is disabled, the function is failing before it emits, or the function was deleted.
3. Read the state parameter `/citadel/<env>/ledger-export/state` (JSON): `watermark` is the epoch second up to which rows are archived, `pending` is the export started by the last run, `firstRunAt` is the epoch second of the exporter's first run (it dates the lag while `watermark` is null; do not edit it; it is null on an environment whose first export completed before CIT-638).
4. In the DynamoDB console, open the ledger table, Exports and streams, and read the status and failure reason of the export named in `pending.arn`.

**Likely causes.**

- The export failed: the function's role lost an S3 or KMS permission, the bucket's default Object Lock retention or key policy rejected the write, or point-in-time recovery was switched off on the table (an incremental export needs it).
- The export has been `IN_PROGRESS` for a long time (a very large table).
- A gap older than 34 days: the function starts a full export again and the lag stays high until it completes.
- The rule or the function was disabled during maintenance.

**Remediation.**

1. Fix the cause named by the log or the export's failure reason, then wait for the next run (6 hours) or invoke the function by hand. A failed export keeps the watermark, so the next export re-covers the same window; nothing is skipped.
2. Never edit the state parameter to move the watermark forward: rows before it would never be archived. To force a fresh full export, delete the parameter; the next run starts a full export and stores a new `firstRunAt`.
3. The lag falls back under the threshold once an export completes and the next run records it.

**Restore and query.** Exports are DynamoDB JSON in gzip files. The first (full) export keeps its data files under `s3://<bucket>/ledger/<env>/full/AWSDynamoDB/<exportId>/data/`. A later (incremental) export keeps only `_started` and its manifests under `.../incremental/AWSDynamoDB/<exportId>/`; the data files of every incremental export share one folder, `.../incremental/AWSDynamoDB/data/`, so find an export's files through the `dataFileS3Key` entries in its `manifest-files.json` (one JSON object per line, each with the full key). An incremental export of a window with no changes still writes data files, each an empty 20-byte gzip. Each file has one `{"Item": {...}}` per line (incremental exports use `NewImage` / `OldImage` and `Keys`; a TTL expiry shows as a record with no `NewImage`). The archived rows are the `NewImage` records.

- **Query in place.** Create an Athena table over a prefix with the JSON SerDe, `findingId`, `orgId`, `scope_evaluated`, `decision` and `timestamp` as columns (each value nested under its DynamoDB type, for example `findingId.s`), and select the rows for an organisation and period. Use the workgroup's own KMS-encrypted result location. The Athena role needs `kms:Decrypt` on the `alias/citadel-ledger-export-<env>` key.
- **Restore a row.** Import with `aws dynamodb import-table` into a NEW table (never into the live ledger, which is write-once), then read from there. Restored rows carry their original `ttl`; clear or extend it before enabling TTL on the restored table.
- **Retention.** Objects are Object Lock protected for the bucket's default retention (`LEDGER_EXPORT_RETENTION_DAYS`, default 2555), in the mode `LEDGER_EXPORT_LOCK_MODE` selects (default `governance`). Under governance mode only a principal with `s3:BypassGovernanceRetention` can remove one; under compliance mode nobody can, the account root included. The recommendation is `governance` first and `compliance` for regulated production once the retention length is settled; the full guidance is in [DEPLOYMENT.md](DEPLOYMENT.md#ledger-export-cit-569). A mode change applies to new objects only.

<a id="ledger-export-go-live-verification"></a>
**Go-live verification.** The export function's role cannot list or read the archive bucket, so nothing in the deployment proves that an export lands, is encrypted with the right key and is locked. The operator-run check does:

```bash
cd backend
npm run verify:ledger-export -- --environment <env> [--region <region>] [--profile <profile>]
```

Options: `--timeout-minutes <n>` (default 25), `--no-invoke` (verify the export recorded in the state parameter instead of starting one) and `--incremental` (expect an `INCREMENTAL_EXPORT`; with a watermark under 15 minutes old it verifies nothing, says so and exits 3, because the function starts no export that soon). Region and credentials come from the AWS SDK defaults unless `--region` or `--profile` is given. It resolves the bucket, key, state parameter, function and table from the outputs of `citadel-arbiter-<env>`, so the environment must have been deployed with the stack version that adds them (`LedgerExportBucketName`, `LedgerExportKeyArn`, `LedgerExportStateParameterName`, `LedgerExportFunctionName`, `LedgerTableName`).

What it proves, in order, each as a named check in the JSON report on stdout:

1. The export function runs and a `pending` export is recorded in the state parameter (`invoke`, `state`).
2. DynamoDB reports the export `COMPLETED` (`export-completed`; it polls every 15 seconds, and a `FAILED` export reports its failure code).
3. `manifest-summary.json` and `manifest-files.json` exist under `<prefix>/full/` (or `incremental/`) `AWSDynamoDB/<exportId>/`, and every data object that `manifest-files.json` names (`dataFileS3Key`) exists (`objects`). The data keys come from that manifest because the layout differs by export type: a full export's data sits under `<exportId>/data/`, an incremental export's in the shared `incremental/AWSDynamoDB/data/` folder. The `objects` detail names the export type, the number of data files and the item count; a failure names the missing key. An export with no items passes, with or without data files listed. An export whose manifest lists no data file but whose item count is above 0 fails. The summary's `itemCount` is reported next to the table's `ItemCount` (`manifest-summary`). A full export that holds no items while the table reports some fails; the table's count is only refreshed about every 6 hours, so a difference is informational.
4. Every data object is encrypted with `aws:kms` and the export key (`sse-kms`), and one data object (the first that holds items, else the first listed) can be read and gunzipped, which proves `kms:Decrypt` works for the operator (`kms-decrypt`). A zero-item data file is an empty gzip stream; it passes when `manifest-files.json` lists 0 items for it, and fails when the manifest lists items for it. With no data file listed, `kms-decrypt` and `object-retention` pass with a detail saying there was nothing to read.
5. The bucket has an Object Lock default retention (mode and days are reported, `object-lock-configuration`) and that data object carries a retention mode and a `RetainUntilDate` of at least its write time plus the retention days minus one day (`object-retention`).

The report is `{environment, exportArn, kind, checks: [{name, status, detail}], passed}`. Exit code 0 means every check passed, 1 that a check failed, 2 bad arguments, 3 skipped. The command only reads, apart from invoking the export function: it never deletes, puts or modifies an object, parameter or table.

**Nothing new to export.** When the state parameter held a pending export before the invocation, the invocation finished it (the watermark moved to that export's end time) and the new watermark is under 15 minutes old, the export function starts no further export: it waits that long between incremental exports. The `state` check then passes with a detail that begins `nothing new to export`, the run ends there with exit code 0, and no export was verified. Run the command again at least 15 minutes after that watermark to see an export land. The 15 minutes are `MIN_INCREMENTAL_WINDOW` in the export function (`arbiter/ledgerExport/index.py`); the script holds the same value as `MIN_INCREMENTAL_WINDOW_SECONDS`, and a test fails when the two differ. Any other missing export still fails the `state` check with `no pending export in the state parameter after the invocation`: nothing was pending before the invocation, the pending export did not complete (the watermark did not move), or the 15 minutes had passed and the function still started none.

Permissions the operator needs: `lambda:InvokeFunction` on the export function (not with `--no-invoke`), `ssm:GetParameter` on the state parameter, `dynamodb:DescribeExport` and `dynamodb:DescribeTable`, `s3:ListBucket`, `s3:GetObject`, `s3:GetObjectRetention` and `s3:GetBucketObjectLockConfiguration` on the export bucket, `kms:Decrypt` on the export key, and `cloudformation:DescribeStacks`.

Expected runtime: a few minutes for a small ledger, up to the timeout (25 minutes by default) for a large one, almost all of it spent waiting for DynamoDB. Run it once in a non-production environment before the first production deploy, once after that deploy, and with `--incremental` (at least 15 minutes after the first export completed) to see an incremental export land. If an export is already `IN_PROGRESS`, the run verifies that export instead of starting another.

**Escalation.** Record the lag, the watermark, the failing export's status and the time it was first noticed. The platform on-call engineer triages; the governance lead decides whether any rows that expired un-archived need to be reconstructed from other sources.

<a id="citadel-ledger-export-errors"></a>

## citadel-ledger-export-errors

**Symptom.** The ledger export Lambda, which runs every 6 hours, errored at least once in a 5 minute period. A run could not start an export (the error is re-raised, the state is not changed) or could not read or describe the pending one. It is safe to retry: the client token of an export derives from its window, so the same window is the same export.

**First checks.**

1. Run the shared Lambda error query against `LedgerExportFunction`'s log group and read the exception (`ClientError` code and operation).
2. A `PointInTimeRecoveryUnavailableException` means point-in-time recovery is off on the ledger table; turn it on (it is on in the stack) and wait for the next run.
3. `AccessDeniedException` on `ExportTableToPointInTime`, S3 or KMS means IAM drift on the function's role.
4. `ExportConflictException` or `InvalidExportTimeException` means an export is already running for that window or the window was too short; the next run resolves it.

**Likely causes.**

- Point-in-time recovery switched off on the table, or the table was recreated.
- IAM drift on the function's role, the bucket policy or the key policy.
- `LEDGER_TABLE_ARN`, `LEDGER_EXPORT_BUCKET`, `LEDGER_EXPORT_KMS_KEY_ARN` or `LEDGER_EXPORT_STATE_PARAM` missing from the function environment after a deploy.

**Remediation.** Restore the grant, the setting or the environment variable through the normal release path ([RELEASE_RUNBOOK.md](RELEASE_RUNBOOK.md)), then confirm the next run logs `started` or `completed`. See [citadel-ledger-export-lag](#citadel-ledger-export-lag) for the export itself.

**Escalation.** Record how many runs failed and the exception. The platform on-call engineer triages; the arbiter service owner approves any change to the archive bucket or its key.

<a id="citadel-cap-mail-bounce-rate"></a>

## citadel-cap-mail-bounce-rate

**Symptom.** The SES bounce rate of the account (`AWS/SES`, `Reputation.BounceRate`, hourly maximum) reached 5 percent. Amazon SES puts an account under review at 5 percent and can pause its sending at 10 percent. The alarm exists only in an environment where `CAP_MAIL_FROM_ADDRESS` is set. The metric is the whole account's, so mail that other systems send from the same account counts too ([CAP_MAIL.md](CAP_MAIL.md)).

**First checks.**

1. Read the bounce and complaint notifications on the bounce topic ([Set up the cap-mail sender](#cap-mail-sender-setup), step 4) for the recipient addresses and the bounce type. If no topic is attached, attach it first; until then the bounces are not visible.
2. Find the integration: a `capability-call` ledger row records each admitted call (`details.integrationId`, `details.capability` = `mail`), and the `citadel-cap-mail-{env}` function log shows the calls.
3. Check the account's sending state: `aws sesv2 get-account` (`SendingEnabled`, `EnforcementStatus`).

**Likely causes.**

- An integration whose `allowedRecipientDomains` lists a domain with many dead mailboxes.
- Agent code that sends to addresses it has guessed or generated.
- Mail from another system in the same SES account.

**Remediation.** Remove the domain from the integration's `allowedRecipientDomains` (the next call to it is refused). To stop all agent mail at once, clear `CAP_MAIL_FROM_ADDRESS` and deploy the arbiter stack through the normal release path ([RELEASE_RUNBOOK.md](RELEASE_RUNBOOK.md)); every call then answers `not_configured`. Suppressed addresses are listed with `aws sesv2 list-suppressed-destinations`.

**Escalation.** Record the rate, the integration, the domain and the time. The platform on-call engineer triages; the owner of the organisation decides whether the integration may keep a mail allowlist.

<a id="citadel-supervisor-errors"></a>

## citadel-supervisor-errors

**Symptom.** The Supervisor Lambda, which decomposes requests and routes them to workers, reported 3 or more errors in 5 minutes. New requests are not being dispatched.

**First checks.**

1. Run the shared Lambda error query against the Supervisor function's log group.
2. Check Bedrock throttling: look for `ThrottlingException` in the same log group, and compare with Bedrock invocation metrics for the configured Supervisor model.
3. Verify the Supervisor's model resolution: look for fallback-to-default log lines, which indicate the model catalog entry is missing or not invokable (see [MODEL_SELECTION.md](MODEL_SELECTION.md)).
4. Check whether [citadel-governance-mode-unresolved](#citadel-governance-mode-unresolved) fired; a strict-mode fallback can make the Supervisor refuse dispatches.

**Likely causes.**

- Bedrock quota exhaustion or an unavailable model.
- A governance gate blocking dispatch after a mode change.
- Malformed input events after a schema change in the intake agent.
- Deploy regression.

**Remediation.**

1. For Bedrock throttling, reduce concurrency or request a quota increase; switch the Supervisor slot to an alternative model in the model-selection admin UI if the configured model is unavailable.
2. For a governance block, follow [GOVERNANCE_ROLLOUT_RUNBOOK.md](GOVERNANCE_ROLLOUT_RUNBOOK.md#rollback-procedure) to move the mode back to the previous value.
3. For a deploy regression, roll back via [RELEASE_RUNBOOK.md](RELEASE_RUNBOOK.md).

**Escalation.** Record the error class, the model id in use, and the governance mode at the time. The platform on-call engineer triages; the arbiter service owner decides on a model switch or rollback; the governance lead decides on any mode change.

<a id="citadel-fabricator-errors"></a>

## citadel-fabricator-errors

**Symptom.** The Fabricator Lambda, which generates agents and tools from specifications, reported 3 or more errors in 5 minutes. Fabrication requests are failing or being redelivered.

**First checks.**

1. Run the shared Lambda error query against the Fabricator function's log group and note the fabrication id.
2. Check the `citadel-fabricator-dlq` queue depth.
3. Check whether [citadel-fabricator-stale-pending-claim](#citadel-fabricator-stale-pending-claim) also fired, which indicates the same fabrication is being retried while wedged.
4. Look for registry write failures (conditional check failures on the agent registry table) in the logs.

**Likely causes.**

- Model output that fails the specification schema validation.
- Registry conflicts when a fabrication retries after a partial commit.
- Bedrock throttling or a model that is no longer invokable.
- Missing IAM permissions after a policy change to the fabricator role.

**Remediation.**

1. If a single fabrication is wedged, follow the fabricator section of [runbooks/DLQ_REDRIVE.md](runbooks/DLQ_REDRIVE.md#3-per-consumer-redrive-matrix) to reconcile its PENDING state before any redrive.
2. For model issues, change the Fabricator slot model in the admin UI.
3. For a regression, roll back via [RELEASE_RUNBOOK.md](RELEASE_RUNBOOK.md).

**Escalation.** Record the fabrication ids affected and whether any partially registered agents exist. The platform on-call engineer triages; the arbiter service owner approves cleanup of partial registry records.

<a id="citadel-eval-judge-errors"></a>

## citadel-eval-judge-errors

**Symptom.** The eval_judge Lambda, which scores agent outputs for the eval pipeline, reported 3 or more errors in 5 minutes. Eval scores stop arriving and drift detection loses its input.

**First checks.**

1. Run the shared Lambda error query against the eval_judge function's log group.
2. Check the `citadel-eval-dispatch-dlq` queue depth.
3. Confirm the judge model is still invokable and not throttled.

**Likely causes.**

- Judge model throttling or removal from the catalog.
- Samples that exceed the judge prompt size limit.
- Schema changes in the eval sample records.

**Remediation.**

1. Fix the sample or prompt size issue and redeploy through the release path.
2. If messages reached the DLQ, redrive them with [runbooks/DLQ_REDRIVE.md](runbooks/DLQ_REDRIVE.md) once the handler is fixed. Eval samples are safe to redrive; scoring is idempotent per sample.
3. Watch [citadel-eval-drift](#citadel-eval-drift) afterwards, because a gap in scores can produce a spurious drift reading.

**Escalation.** Record the time window with no scores so the eval owner can discount it. The platform on-call engineer triages; the eval or governance lead decides whether the gap needs backfilling.

<a id="citadel-fabricator-stale-pending-claim"></a>

## citadel-fabricator-stale-pending-claim

**Symptom.** The custom metric `CitadelArbiter FabricatorStalePendingClaim` (dimension `Consumer=fabricator`) was greater than 0. The Fabricator received a redelivered message while a prior attempt for the same fabrication was still in `PENDING`. The message was acknowledged, not sent to the DLQ, so nothing will retry it automatically. This is a poisoned or wedged fabrication.

**First checks.**

1. Run the stale-PENDING scan described in the fabricator section of [runbooks/DLQ_REDRIVE.md](runbooks/DLQ_REDRIVE.md#3-per-consumer-redrive-matrix) to list fabrications stuck in `PENDING`.
2. In the Fabricator function's log group, search for `stale_pending` (or the fabrication id) to see when the first attempt started and whether it ever completed.
3. Check [citadel-fabricator-errors](#citadel-fabricator-errors) for the same window.

**Likely causes.**

- The first attempt crashed after claiming the fabrication but before writing a terminal state.
- The first attempt is still running past the SQS visibility timeout, so SQS redelivered.
- A prior partial fix left orphaned PENDING rows.

**Remediation.** Follow the fabricator reconciliation steps in [runbooks/DLQ_REDRIVE.md](runbooks/DLQ_REDRIVE.md): decide per fabrication whether to reset it to a retryable state or mark it failed, then re-submit if the user still needs it. Do not simply resend the message while the row is PENDING; the alarm will fire again.

**Escalation.** Record each stuck fabrication id, the chosen disposition, and who requested the fabrication. The platform on-call engineer performs the scan; the arbiter service owner decides the disposition for each stuck row.

<a id="citadel-governance-mode-unresolved"></a>

## citadel-governance-mode-unresolved

**Symptom.** The sum of `Citadel/Workflows GovernanceModeUnresolved` across the reasons `environment_unset`, `ssm_error`, `invalid_value`, `org_read_error` and `cutoff_missing` was greater than 0. A governance gate could not read its enforcement mode from SSM and fell back to the last known good value or to `strict`, or (`org_read_error`) it could not read an organisation's enforcement override and used the last known good override or the deployment mode, or (`cutoff_missing`) the effective mode is `shadow` or `strict` but `effective_at` is absent, `__EMPTY__` or not a timestamp. Agents may be blocked unexpectedly, or an organisation may be enforced at the deployment mode instead of its own stricter mode.

**First checks.**

1. Look at which `Reason` dimension carried the count in the CloudWatch metrics console; it tells you whether the `ENVIRONMENT` variable is missing, the SSM read failed, the parameter holds an invalid value, the organisation row could not be read, or the grandfathering cutoff is missing.
2. Open the `/citadel/governance/enforce/...` SSM parameter for this deployment and confirm it holds one of `permissive`, `shadow`, `strict`.
3. In the gate reader's Lambda log group (Supervisor or the governance gate functions), search for `GovernanceModeUnresolved` to see the raw error, typically `AccessDeniedException` or `ParameterNotFound`.
4. For `org_read_error`, confirm `ORGANIZATIONS_TABLE` is set on the worker, step runner, supervisor and workflow timeout watchdog, and that their roles still hold the attribute-restricted `dynamodb:GetItem` grant on the organisation table (the request must carry a `ProjectionExpression`; a bare GetItem is denied by design so `EXTERNAL_ID#` rows stay unreadable). For `ssm_error`, check the same four functions for `ENVIRONMENT` and the `ssm:GetParameter` grant on `/citadel/governance/enforce/<env>` and `/citadel/governance/effective_at/<env>`.
5. For `cutoff_missing`, read `/citadel/governance/effective_at/<env>` (see the `cutoff_missing` paragraph below).

**Likely causes.**

- Someone wrote an unsupported value to the parameter during a rollout.
- The reader's IAM grant on the parameter or its KMS key was removed.
- A deploy shipped without the `ENVIRONMENT` variable on the reader.
- SSM throttling under a burst of gate evaluations.
- The organisation-table grant or `ORGANIZATIONS_TABLE` env was removed, or the Python code deployed before the grant did (`org_read_error`).

<a id="governance-cutoff-missing"></a>
**`cutoff_missing`.** The mode is `shadow` or `strict` (both the Python gates and the TypeScript project gates use the effective, merged deployment and organisation mode, `backend/src/utils/is-grandfathered.ts` `isGrandfatheredDecision`) and `/citadel/governance/effective_at/<env>` holds no usable cutoff: the parameter is absent, holds the seeded `__EMPTY__`, an empty value, or something that is not an ISO-8601 timestamp, and no organisation cutoff fills the gap. Both runtimes then grandfather nothing and carry the decision reason `cutoff_missing`. Under `strict` the Python dispatch gates refuse (the release gate refuses an agent with no release pointer, the record-approval gate refuses a record with no approval status). Under `shadow` the Python gates (release gate, record-approval) record would-block only, and so do the TypeScript project phase gates C3, C7 and C10 (`backend/src/lambda/project-resolver.ts`, `runPhaseGate`): a project that lacks the required artefact is allowed and counted in `ProjectPhaseGateWouldBlock` (dimensions `Gate`, `Mode`). Under `strict` the TypeScript gates reject every such project with a `ValidationError`, so stamp `effective_at` BEFORE moving `enforce` to `strict`. `permissive` is unchanged and still treats a missing cutoff as "grandfather everyone", so it never emits this reason. A missing `ENVIRONMENT` counts as `environment_unset`, not as this reason. One datapoint is emitted per container about every 30 seconds while the state lasts.

- _Cause._ The mode was flipped outside `setGovernanceMode`, for example `aws ssm put-parameter --overwrite` on `enforce`, which does not stamp `effective_at`. The `GovernanceEffectiveAtTrigger` custom resource only stamps it on a deploy that changes the seed.
- _Effect._ Nothing is grandfathered until `effective_at` is stamped. Projects and agents that predate the gates are held to them.
- _Fix._ Stamp the cutoff, then let the readers refresh. Either run `setGovernanceMode` for a mode change (it stamps a cutoff that is still `__EMPTY__` when the target is `shadow` or `strict`), or write the timestamp yourself:

  ```bash
  aws ssm put-parameter --name /citadel/governance/effective_at/<env> --type String --overwrite \
    --value "$(date -u +%Y-%m-%dT%H:%M:%SZ)" --region <region>
  ```

  Choose the instant on purpose: a project or agent created before it is grandfathered, one created after it is not. Then wait for the caches (60 seconds for TypeScript, 300 seconds for the Python arbiter) or let the `governance.mode.transition` refresher bump `MODE_GENERATION`, and confirm the `cutoff_missing` series returns to 0.

An organisation's own override reaches a warm Python Lambda up to 5 minutes after it is set (the reader caches it for 300 seconds, longer than the 60 seconds of the TypeScript resolvers). During an organisation-table outage the last override the container read keeps applying.

**Remediation.** Follow [GOVERNANCE_ROLLOUT_RUNBOOK.md](GOVERNANCE_ROLLOUT_RUNBOOK.md), specifically the Supervisor Dispatch Enforcement Mode section for the parameter contract and the Rollback Procedure if the fallback to `strict` is blocking work. Correct the parameter value or restore the IAM grant, then confirm the metric stops incrementing.

**Escalation.** Record the reason dimension, the parameter value found, and what mode gates were effectively enforcing during the window. The platform on-call engineer fixes the plumbing; the governance lead decides whether any blocked or waved-through decisions need review.

<a id="citadel-governance-policy-invalid"></a>

## citadel-governance-policy-invalid

**Symptom.** `Citadel/Workflows GovernancePolicyInvalid` (the series without dimensions) was greater than 0 in a 5 minute window. The governance loader found a policy row it cannot trust. In `strict` mode the row stops granting authority or every dispatch is refused; in `shadow` and `permissive` it is kept, counted and logged.

**First checks.**

1. In the CloudWatch metrics console open `Citadel/Workflows GovernancePolicyInvalid` with the `Kind` and `Reason` dimensions. `Kind` is the table (`unit`, `rule`, `case_law`, `contract`) or `table` for an unset table variable; `Reason` is the defect.
2. In the log group of the Supervisor, the worker wrapper or the step runner, filter on `governance_policy_invalid`. Each WARNING carries `policy_kind`, `policy_id` and `policy_reason`, and its `action` is `fail_closed`, `skipped` or `kept`.
3. Match the reason to the row:
   - `expiry_not_numeric` (`unit`): the authority unit's `expiryTimestamp` is not a finite epoch-seconds number (text, a date string, NaN or infinity). Strict drops the unit, so the agent loses that authority. Write the expiry as epoch seconds, or remove the attribute for a unit that must not expire.
   - `rules_missing`, `rules_unparsable`, `rules_not_list` (`rule`): the constitutional layer has no `rules` attribute, or one that is not a JSON list. Strict denies every dispatch the other steps would permit. Write `rules` as a list; an explicit empty list means the layer has no rules.
   - `unknown_operator`, `missing_field`, `non_numeric_operand` (`rule`): fix the rule, or remove it.
   - `empty_pattern`, `unknown_pattern_key` (`case_law`): see [GOVERNANCE_POLICY_MODEL.md](GOVERNANCE_POLICY_MODEL.md).
   - `unknown_conflict_resolution`, `invariants_not_list`, `invariants_unparsable`, `stop_rights_not_list`, `stop_rights_unparsable` (`contract`): the composition contract row holds a value the loader cannot use. Strict keeps the contract and denies every request it governs, with a reason that starts `composition_contract_invalid:`. Write `conflictResolution` as `halt_and_escalate`, `default_deny` or `precedence_resolution`, and `invariants` and `stopRights` as lists. `invalid_party_a` and `invalid_party_b` (`contract`): `partyA` or `partyB` is not a non-empty string; the loader skips the row in every mode, so correct or delete it.
   - `table_unset` (`table`): one of `AUTHORITY_UNITS_TABLE`, `COMPOSITION_CONTRACTS_TABLE`, `CASE_LAW_TABLE` or `CONSTITUTIONAL_LAYERS_TABLE` is missing on a function that evaluates governance. Strict refuses every dispatch from that function with a reason that ends in `policy_table_unset:<variable>`. Restore the variable on the function in the arbiter stack and redeploy.
4. After correcting the row, the next state load (within 5 minutes, or at once with a new container) stops counting it.

**Likely causes.**

- A hand-written authority unit or layer row with an unexpected attribute type.
- A deploy that dropped a table variable from a Lambda.
- A seed or migration script that wrote a layer without `rules`.

**Remediation.** Correct the row (or the variable) as above. Do not move the deployment out of `strict` to silence the alarm: that keeps the defective row in force. If agents are blocked and the fix will take time, follow the Rollback Procedure in [GOVERNANCE_ROLLOUT_RUNBOOK.md](GOVERNANCE_ROLLOUT_RUNBOOK.md).

**Escalation.** Record the `Kind`, `Reason`, the row id from the log, who last wrote it, and which dispatches were refused or kept. The governance lead decides whether any refused or kept decision needs review.

<a id="citadel-worker-errors"></a>

## citadel-worker-errors

**Symptom.** The worker agent wrapper Lambda reported 3 or more errors in 5 minutes. Workflow nodes executed by workers are failing.

**First checks.**

1. Run the shared Lambda error query against the worker agent wrapper function's log group; filter by `runId` or `executionId` if you have one from a user report.
2. Check `citadel-worker-agent-dlq` depth and [citadel-worker-dlq-depth](#citadel-worker-dlq-depth).
3. Open a failing execution in the trace viewer and look at the worker span for the fault annotation ([TRACING_RUNBOOK.md](TRACING_RUNBOOK.md#operator-query-show-me-every-trace-for-one-flow)).
4. Look for scoped credential vending failures (`AssumeRole` denied) in the logs; workers run under per-agent STS sessions.

**Likely causes.**

- A downstream tool, data store or integration is failing (check the integration's own health in the UI).
- STS credential vending denied because of an IAM trust-path change ([AGENT_PERMISSIONS.md](AGENT_PERMISSIONS.md)).
- Bedrock throttling for the worker's model.
- Prompt-injection sanitization rejecting an imported agent's output.

**Remediation.**

1. Fix the downstream dependency or credentials.
2. For a code regression, roll back via [RELEASE_RUNBOOK.md](RELEASE_RUNBOOK.md).
3. Redrive parked messages using [runbooks/DLQ_REDRIVE.md](runbooks/DLQ_REDRIVE.md) after the fix.

**Escalation.** Record the worker agent ids, the tool or integration involved, and the affected executions. The platform on-call engineer triages; the owning team of the failing integration or data store fixes it; the arbiter service owner approves redrive for NEEDS-RECONCILE consumers.

<a id="citadel-agent-runner-failures"></a>

## citadel-agent-runner-failures

**Symptom.** The worker counted at least one failed run of the agent runner Lambda (`citadel-agent-runner-tenant-<env>`, the function that runs agent code for the worker) in 5 minutes: the metric `AgentRunnerFailed` in `Citadel/Workflows`. A run is counted when the invoke raised (a throttle, a timeout, a connection error), the function answered with a function error, or the answer was not the version-1 envelope. An agent that fails inside a runner that answered normally is a node failure and is not counted here ([citadel-workflow-node-failure](#citadel-workflow-node-failure)).

**This alarm replaces the alarm on the runner's own `Errors` metric.** The runner's process exits after every run (CIT-852). On the fixture run of 2026-12-18 the runner's `Errors` metric counted 1 per run (Sum 5 for 5 runs) and its log had one `Runtime.ExitError` line for every run, with every answer successful. That is one observation, and no test shows how Lambda treats that exit. Do not read the `Errors` metric or the `Runtime.ExitError` lines as failed runs unless a later observation says otherwise; the worker is the invoker and knows which runs failed, so it counts them.

**First checks.**

1. In the worker's log group, search for `agent_runner_failed`. Its `kind` is `unavailable` (the invoke raised), `function_error` or `bad_response`. Also search for `AgentRunnerUnavailable`, `AgentRunnerError` and `AgentRunnerBadResponse` to see which executions and nodes were hit.
2. For `function_error`, the worker's `agent_runner_function_error` line names the error type. Read the runner's log group for the same time and look past the `Runtime.ExitError` lines that the fixture run of 2026-12-18 showed for every run. To tell the runs' processes apart in that log group, read `processId` on the `agent_child_finished` lines (one random value per runner process, CIT-876); `hostPid` can repeat between processes and does not tell them apart.
3. Check whether [citadel-agent-runner-throttles](#citadel-agent-runner-throttles) fired in the same window: a throttled invoke is counted here too.
4. A workflow-node run that fails here is reported to the step runner as `node.failed`. The worker returns normally, so [citadel-worker-errors](#citadel-worker-errors) and the worker DLQ do not show it; check [citadel-workflow-node-failure](#citadel-workflow-node-failure).

**Before the first deploy that holds the tenant runner (CIT-866, CIT-878).** The runner has a new name and tenant isolation, and CloudFormation can only create that as a replacement of the earlier function (`FunctionName` and `TenancyConfig` both require replacement). `deploy.sh` stops at its replacement gate, before any stack is deployed, and prints `✗ Hard replacement detected` with `REPLACE → [~] AWS::Lambda::Function AgentRunner ... replace`. A step-by-step run of the command for 9cd93bf7 on 2026-12-18 stopped there, and all ten stacks stayed at 9ca0b49d. The replacement is intended: CloudFormation creates `citadel-agent-runner-tenant-<env>` and deletes the earlier function when the deploy cleans up.

1. Read the gate's list in the output. The flag admits every hard replacement in the diff, not only this one, so go on only when the only hard replacement listed is `AgentRunner`. The two Lambda layer replacements that the gate prints as `benign immutable-version replace` are not gated.
2. Run the same command again with the flag added, for example `CDK_DOCKER=docker ./deploy.sh --all --allow-deletions --allow-replacements --expect-ref <sha>`.
3. The flag is for the first deploy that holds this change. The diff of later deploys has no runner replacement, so later deploys do not need it, and leaving it on would let an unplanned replacement through.

**After a deploy that changes the runner function (CIT-866), read-only.** Run it after one fixture run, with credentials that may read Lambda and CloudWatch Logs.

1. `aws lambda get-function-configuration --function-name citadel-agent-runner-tenant-<env>`: `TenancyConfig.TenantIsolationMode` is `PER_TENANT`. `aws lambda get-function-concurrency` on it: `ReservedConcurrentExecutions` is 20.
2. `aws lambda list-functions` for names that start with `citadel-agent-runner`: one function, the one with `tenant` in its name. The runner function of earlier deploys is deleted by CloudFormation when the deploy cleans up; its log group was created by Lambda, not by the stack, so it stays with no retention until someone sets one or deletes it.
3. In the runner's log group `/aws/lambda/citadel-agent-runner-tenant-<env>`, search for `agent_run_tenant`: one line per run, and its `tenantId` is the fixture organisation's name as `runner_tenant.encode_tenant_id` writes it (capitals as `+` and the lower-case letter, any other character that is not a lower-case letter, a digit, `.`, `_` or `-` as `=` and two hexadecimal digits per byte, so `Default` is `+default`). A `tenantId` of `null` means Lambda delivered no tenant id with the event: stop and read [AGENT_PERMISSIONS.md](AGENT_PERMISSIONS.md).
4. With one run from a second organisation, its `agent_run_tenant` line has another `tenantId` and sits in a different log stream (a different execution environment) from the first organisation's runs. Same-organisation runs may share a stream.
5. The worker's log has no `agent_runner_tenant_refused`, `TooManyRequestsException` or `InvalidParameterValueException` for these runs, and the runs succeeded.

**Likely causes.**

- A runner timeout (the function limit is 15 minutes) or a lost response.
- The worker's log has `agent_runner_invoke_failed` with `TooManyRequestsException` (CIT-866): the runner has Lambda tenant isolation, and Lambda limits its tenant environments, active or idle, to 2,500 per 1,000 concurrent executions (documented). Read as linear in the reserved concurrency (derived), the reservation of 20 gives 50 environments, and each organisation that ran within an environment's idle time holds one. Above the limit the invoke is refused and the worker does not retry it, so the run fails with `AgentRunnerUnavailable` and is counted here. See [citadel-agent-runner-throttles](#citadel-agent-runner-throttles).
- Every run fails at once with `InvalidParameterValueException` in the worker's `agent_runner_invoke_failed` line: the invoke named a tenant id and the function has no tenant isolation, or the function has it and the invoke named none. The function in this stack has it, so a worker that sends no tenant id, or a stack that was rolled back to the earlier runner function, is the cause. The worker refuses a run with no organisation itself (`agent_runner_tenant_refused`, `CredentialRefusal`) before it invokes anything.
- A code regression in the runner host or the shared layer.
- Every run fails at once with `AgentRunnerError ... AgentRunnerNotIsolated` in the worker's log (CIT-852): the function ran under the runtime's own loop, not the one-run bootstrap, and the host refuses to serve a second tenant in that process. Check the runner's configuration: `AWS_LAMBDA_EXEC_WRAPPER` must be `/var/task/agent_runner_wrapper.sh`, and the code package must hold `agent_runner_wrapper.sh` (executable) and `agent_runner_bootstrap.py`. A wrapper that does not recognise the runtime's start command logs `agent runner wrapper: unexpected runtime command` and the function fails to start; read the runtime command in the log and fix the wrapper. Do not remove the refusal in `agent_runner_host.lambda_handler` to get runs through: it is what keeps one tenant's credentials out of another tenant's reach.
- The runner's log group holds `descendant_kill_incomplete` (level ERROR, CIT-867): when a run ended, the runner killed the agent's process tree in 20 passes that each found a process and one was still there, so the agent code keeps forking new processes. The line is not written for a process that forks and exits faster than the runner's listing of `/proc` can follow, so its absence does not prove that nothing outlived the run. `descendant_processes_killed` (WARNING, with the `WorkerStrayProcessesKilled` metric) names how many were killed. Match the time of the line with the runs listed in the triage steps above and review that agent's code.

**Remediation.**

1. Fix the agent or roll back a regression ([RELEASE_RUNBOOK.md](RELEASE_RUNBOOK.md)).
2. Re-run the workflow from the app's Workflows tab.
3. `AgentRunnerUnavailable` is not retried by default: the worker cannot tell a throttle (the runner never started) from a lost answer (the runner may have run), and a retry could run the agent twice, so mail or writes could happen twice. An author may list `AgentRunnerUnavailable` in a node's `retryableErrors` (at most 5 retries, backoff up to 900 s); do that only for an agent whose run is safe to repeat.

**Escalation.** Record the agent ids, the execution ids and the error class. The platform on-call engineer triages; the agent's author decides whether it is safe to retry.

<a id="citadel-agent-runner-throttles"></a>

## citadel-agent-runner-throttles

**Symptom.** The agent runner Lambda was throttled at least once in 5 minutes. (A run refused above the runner's tenant environment limit is not known to show here: see the second check.) A throttled invoke is a failed run: it is not retried, so the node fails with `AgentRunnerUnavailable` and is not run later.

**First checks.**

1. In the Lambda console, compare the runner's `ConcurrentExecutions` with its reserved concurrency of 20. If it sits at 20, the reservation is the limit.
2. If `ConcurrentExecutions` is below 20, the account concurrency quota is exhausted by other functions; check the account-wide `ConcurrentExecutions` against the quota.
3. Check the worker's log for `agent_runner_invoke_failed` with `TooManyRequestsException` (CIT-866). The runner has Lambda tenant isolation, one environment per organisation, and Lambda limits a function's tenant environments, active or idle, to 2,500 per 1,000 concurrent executions (documented). Taken as linear in the reserved concurrency (derived, not documented), a reserved concurrency of 20 gives 50 environments. Count the organisations that ran in the last hour or so: if that is near 50, the limit is the cause, not concurrency. An invoke above the limit fails and is not retried; the failures alarm counts it. Whether it also counts in `Throttles` is not documented, so this alarm may not fire for it.
4. Check the worker queue's `ApproximateAgeOfOldestMessage` and [citadel-workflow-queue-wait](#citadel-workflow-queue-wait). The queue's maximum concurrency is 8, so a worker should not meet a full runner unless runs are overrunning (a runner can keep running after its worker timed out).

**Likely causes.**

- A burst of runs together with runs that overran their worker's 15 minute timeout.
- The account's unreserved pool is exhausted, or the quota is too low for the reservations.

**Remediation.**

1. Re-run the failed nodes after the load subsides.
2. If load is sustained, raise the runner's reserved concurrency (`AGENT_RUNNER_RESERVED_CONCURRENCY` in `backend/lib/arbiter-stack.ts`); it also raises the tenant environment limit, by 2.5 per unit (derived). Keep the queue's maximum concurrency below it. The reservation takes from the unreserved pool; AWS keeps 100 unreserved, so request a quota increase first if needed, and the account quota must be at least the sum of all reservations plus 100.
3. Do not list `AgentRunnerUnavailable` in `retryableErrors` to hide throttling: a lost answer takes the same class, and the agent could run twice.

**Escalation.** Record the peak `ConcurrentExecutions`, the account quota and the affected executions. The platform on-call engineer can raise concurrency; the arbiter service owner approves account-level quota requests.

<a id="citadel-offfrontier-escalations"></a>

## citadel-offfrontier-escalations

This alarm notifies the `citadel-governance-escalations` SNS topic, not the general alarm topic.

**Symptom.** `CitadelGovernance OffFrontierEscalations` was greater than 0 over a 1 hour period. At least one agent raised a Jagged-Frontier escalation: it judged that the task it was given lies outside what an AI agent should decide, and handed it to a human.

**First checks.**

1. Open the escalation ledger in the governance UI and read the newest entries (see [GOVERNANCE_UI_GUIDE.md](GOVERNANCE_UI_GUIDE.md)).
2. Search the Supervisor and worker log groups for `OffFrontierEscalation` to find the agent id, task and the reason the agent gave.
3. Check whether the same task type escalated repeatedly in the last day; a pattern suggests a routing problem rather than a one-off judgement.

**Likely causes.**

- The task genuinely needs a human decision; this is the system working as designed.
- A composition contract or constitutional rule is scoped too tightly and forces escalation on routine work.
- A recent prompt or model change made an agent more conservative.

**Remediation.**

1. Resolve the escalated task with the responsible human decision maker.
2. If escalations are spurious, adjust the rule or contract through the governance change process in [GOVERNANCE_ROLLOUT_RUNBOOK.md](GOVERNANCE_ROLLOUT_RUNBOOK.md); do not silence the alarm.

**Escalation.** Record the escalation ids, the human decision taken, and whether the task should stay off the AI frontier. The governance lead owns the decision; the platform on-call engineer only confirms the pipeline delivered the escalation.

<a id="citadel-workflow-fanout-publish-failure"></a>

## citadel-workflow-fanout-publish-failure

**Symptom.** `Citadel/Workflows FanoutPublishFailure` reached 1 or more in a period. The workflow progress fan-out failed to publish an update to AppSync, either a transport error or a GraphQL error. Users stop seeing live node progress even though the workflow may still be running.

**First checks.**

1. In the fan-out handler's log group, search for `FanoutPublishFailure` and read the GraphQL error body; it names the mutation and field that failed.
2. Check AppSync metrics for 5XX in the same window and whether [citadel-appsync-5xx](#citadel-appsync-5xx) fired.
3. Confirm the handler's IAM role still has the field-scoped `appsync:GraphQL` grant for the progress mutation.

**Likely causes.**

- AppSync outage or throttling.
- A schema change renamed or retyped the progress mutation.
- IAM drift on the publisher role.
- A payload larger than the AppSync mutation size limit.

**Remediation.**

1. Restore the grant or fix the mutation payload and redeploy.
2. If the schema change is the cause, roll back the offending deploy via [RELEASE_RUNBOOK.md](RELEASE_RUNBOOK.md).
3. Progress updates are not replayed; tell affected users to refresh the execution view, which reads the persisted state.

**Escalation.** Record the error body and the executions whose progress was lost. The platform on-call engineer triages; the backend service owner decides on rollback.

<a id="citadel-function-errors"></a>

## citadel-\<Function\>-errors

Shared section for the backend per-function error alarms. Covered functions: `AgentMessageHandler`, `GatewayRegistration`, `IntegrationResolver`. Alarm names follow `citadel-<Function>-errors`. The `ProjectResolver` alarm lives in the projects stack and has [its own section](#citadel-projectresolver-errors) with the same procedure.

**Symptom.** The named Lambda reported 5 or more errors in 5 minutes.

- `AgentMessageHandler`: conversational messages to agents are failing; users see errors in chat.
- `GatewayRegistration`: tool registration on the AgentCore Gateway is failing; newly configured integrations are not usable by agents.
- `IntegrationResolver`: integration CRUD and test-connection GraphQL calls are failing.

**First checks.**

1. Run the shared Lambda error query against `/aws/lambda/<function name>` for the function named in the alarm.
2. Group errors by type to tell validation errors (bad client input) from infrastructure errors:

   ```
   filter @message like /(?i)error/
   | parse @message /"errorType":"(?<type>[^"]+)"/
   | stats count(*) by type
   ```

3. Check the matching [read-throttle alarm](#citadel-table-read-throttles) for the table the function depends on, and [citadel-appsync-5xx](#citadel-appsync-5xx).
4. For `GatewayRegistration`, check the gateway target state in the AgentCore console for the failing integration.

**Likely causes.**

- Downstream dependency failure: DynamoDB throttling, Secrets Manager access denied, AgentCore Gateway API errors.
- A deploy that changed a resolver's input contract.
- Credential or STS vending errors for integrations.
- Timeouts caused by a slow external SaaS endpoint.

**Remediation.**

1. If a deploy preceded the errors, roll back via [RELEASE_RUNBOOK.md](RELEASE_RUNBOOK.md).
2. Fix the downstream dependency (restore the secret, re-grant IAM, raise the table capacity).
3. If only one integration is involved, disable it from the UI to stop the error flood while you fix it ([INTEGRATION_SETUP.md](INTEGRATION_SETUP.md)).

**Escalation.** Record the function name, error type histogram, and whether the impact is one tenant or all. The platform on-call engineer triages; the backend service owner decides on rollback.

<a id="citadel-function-throttles"></a>

## citadel-\<Function\>-throttles

Shared section for the backend per-function throttle alarms. Covered functions: `AgentMessageHandler`, `GatewayRegistration`, `IntegrationResolver`. Alarm names follow `citadel-<Function>-throttles`. `ProjectResolver` has [its own section](#citadel-projectresolver-throttles) with the same procedure.

**Symptom.** Lambda throttled 3 or more invocations of the named function in 5 minutes. Requests were rejected before they ran; callers see errors or AppSync timeouts.

**First checks.**

1. In the Lambda console, open the function and compare `ConcurrentExecutions` with its reserved concurrency and with the account concurrency limit.
2. Check whether other functions in the account were throttled at the same time; if so, the account limit, not this function, is the constraint.
3. Check `Duration` for the function; a latency increase multiplies concurrency for the same request rate.

**Likely causes.**

- Traffic spike (a new agent app published, a bulk import, a retry storm from a client).
- A slow downstream call inflating duration.
- Reserved concurrency set too low, or the account limit consumed by another workload.

**Remediation.**

1. Raise reserved concurrency for the function, or request an account concurrency increase.
2. Fix the latency cause if duration is the driver.
3. If a single client is retrying aggressively, rate-limit it at the API Gateway usage plan or disable its API key.

**Escalation.** Record the peak concurrency, the account limit, and the traffic source. The platform on-call engineer can raise reserved concurrency; the backend service owner approves account-level quota requests.

<a id="citadel-table-read-throttles"></a>

## citadel-\<Table\>-read-throttles

Shared section for the backend DynamoDB read-throttle alarms. Covered tables: `Projects`, `Conversations`, `AgentConfig`, `Integrations`. Alarm names follow `citadel-<Table>-read-throttles`.

**Symptom.** `AWS/DynamoDB ThrottledRequests` for the `GetItem` operation on the named table reached 5 or more in each of 2 consecutive 5 minute periods. Reads are being rejected and the resolvers that depend on the table return errors or fall back.

**First checks.**

1. Open the table in the DynamoDB console, Monitor tab, and compare consumed read capacity against the table's mode (on-demand tables throttle when traffic doubles faster than the adaptive limit).
2. Check for a hot partition: look at the `ThrottledRequests` metric by operation and at CloudWatch Contributor Insights if it is enabled for the table.
3. Correlate with the [per-function error alarms](#citadel-function-errors); the function reading the table will show `ProvisionedThroughputExceededException` in its log group.

**Likely causes.**

- A sudden traffic step larger than on-demand scaling can absorb.
- A hot key, for example one organisation or one agent configuration read in a tight loop.
- A new access pattern introduced by a deploy that reads per item instead of batching.

**Remediation.**

1. If the table is provisioned, raise read capacity or enable auto scaling.
2. For a hot key, add caching in the reading resolver or spread the key.
3. For a regression in access pattern, roll back via [RELEASE_RUNBOOK.md](RELEASE_RUNBOOK.md) and fix the query.

**Escalation.** Record the table, the hot key if found, and the capacity change made. The platform on-call engineer can change capacity; the backend service owner decides on schema or access pattern changes.

<a id="citadel-appsync-4xx"></a>

## citadel-appsync-4xx

**Symptom.** AppSync returned 50 or more 4XX errors in each of 2 consecutive 5 minute periods. Clients are sending requests the API rejects: authentication failures, authorization denials, or validation errors.

**First checks.**

1. In the AppSync API's log group, run:

   ```
   fields @timestamp, errors.0.errorType, errors.0.message, fieldName, parentType
   | filter ispresent(errors.0.errorType)
   | stats count(*) by errors.0.errorType, fieldName
   | sort count desc
   ```

2. Check whether `Unauthorized` dominates; if so, confirm Cognito token validity and whether the Cognito user pool or app client changed.
3. Check whether the frontend was deployed recently; a client out of step with the schema produces validation errors.

**Likely causes.**

- Expired or misconfigured Cognito tokens after an auth change.
- A frontend release that queries removed fields.
- A single misbehaving client or script.
- Tenant isolation guards rejecting cross-organisation access ([TENANCY.md](TENANCY.md), [ORG_SCOPING.md](ORG_SCOPING.md)); this is correct behaviour but can spike the metric.

**Remediation.**

1. If the frontend caused it, roll back the frontend stack.
2. If a client is abusing the API, revoke its credentials.
3. If the errors are legitimate guard rejections, tune the threshold only after confirming no real users are affected.

**Escalation.** Record the top error types, the fields, and the caller identity if identifiable. The platform on-call engineer triages; the backend service owner decides on rollback; the security architect reviews any cross-tenant access attempts.

<a id="citadel-provisioner-role-sweeper"></a>

## citadel-provisioner-role-sweeper

**Symptom.** The sum of `Citadel/Reconciler ProvisionerRoleSweepErrors` (dimension `Environment`) was 1 or more in a 1 hour period. The scheduled `ProvisionerRoleSweeperFunction` (hourly) removes orphaned transient provisioner roles `citadel-ds-prov-<dataStoreId>`: roles that `createDataStore` created to provision a resource and failed to delete (see [POLICY_MANAGER.md](POLICY_MANAGER.md#transient-provisioner-role)). The metric counts a role it could not delete and a run that could not list roles. Missing data does not breach: a run that never started publishes nothing, and its failed event lands in `citadel-telemetry-async-dlq` (see [citadel-dlq-not-empty-shared](#citadel-dlq-not-empty-shared)). The same run publishes `ProvisionerRolesSwept`, the number of roles it deleted; a value above 0 means a `finally` delete failed or a resolver invocation died since the last run, which is worth a look even when the alarm is OK.

**First checks.**

1. Open the log group of `ProvisionerRoleSweeperFunction` and read the last `summary:` line. It carries `scanned`, `eligible`, `swept`, `skippedUntagged` and `errors`.
2. Find the failures: filter for `failed to sweep`. Each line names the role and the IAM error.
3. Find roles the sweeper skipped: filter for `skipping`. A `citadel-ds-prov-*` role without the `citadel:transient` tag is never deleted by the sweeper; it was not created by the current `createDataStore`.
4. In IAM, list roles named `citadel-ds-prov-` and compare their creation dates with the log.

**Likely causes.**

- `AccessDenied`: the function role lost a grant on `arn:aws:iam::<account>:role/citadel-ds-prov-*`, or a permissions boundary or SCP now blocks `iam:DeleteRole`, `iam:DeleteRolePolicy` or `iam:DetachRolePolicy`.
- `DeleteConflict`: the role still has an instance profile or a policy the sweeper does not remove. The sweeper removes inline policies and detaches managed policies only.
- `Throttling`: IAM rate limits. The next hourly run retries.
- Repeated `swept` above 0: `createDataStore` keeps failing between creating the provisioner role and its `finally`. Check the `DataStoreResolverFunction` logs for `failed to delete provisioner role` and for timeouts.

**Remediation.** Fix the cause and wait for the next run, or invoke the function once and read the new `summary:` line. A role the sweeper cannot remove can be deleted by hand once its policies are gone: confirm it is older than 2 hours and no `createDataStore` for its data store id is running, delete its inline policy and detach managed ones, then delete the role. To stop deletions while investigating, set `PROVISIONER_SWEEP_DRY_RUN` to `true` on the function; the run then logs `would sweep` for each role and deletes nothing. `PROVISIONER_SWEEP_MAX_ROLES` (default 25) caps the roles deleted per run; a backlog larger than the cap clears over several runs, oldest first.

**Escalation.** Record the role names and the IAM error. The platform on-call engineer owns the IAM grant and the resolver failure. A `citadel-ds-prov-*` role whose trust policy names a principal other than the datastore resolver role goes to the security owner.

<a id="citadel-deploy-smoke-failed"></a>

## citadel-deploy-smoke-failed

**Symptom.** The maximum of `Citadel/Deploy SmokeFailed` (dimension `Environment`) was 1 in a 5 minute period. `deploy.sh` publishes that metric once after every post-deploy smoke that ran: 1 when the smoke step failed, 0 when it passed. The step fails when a check fails, the run exceeds `SMOKE_TIMEOUT_SECONDS`, a `citadel-backend-<env>` stack output is missing, or the smoke fixtures are not configured in an environment other than `dev` and `test`. In each case `deploy.sh` exited 1 and the stacks are deployed but not verified. Missing data does not breach: no deploy means no datapoint, and the alarm returns to OK once the period passes with no new failure. A smoke that did not run (`--no-verify`, a frontend-only or single-stack deploy) and `--dry-run` publish nothing. A `dev` or `test` deploy that skips the smoke because a fixture variable is unset publishes no `SmokeFailed` either, so this alarm stays silent for it; that deploy publishes `SmokeSkipped` 1 instead (see [A skipped smoke](#a-skipped-smoke-citadel-deploy-smokeskipped) below). The publish is best effort: if the deploying principal lacks `cloudwatch:PutMetricData` for the `Citadel/Deploy` namespace, `deploy.sh` prints a warning, the alarm sees nothing, and the exit code and the manifest are the only signals ([DEPLOYMENT.md, smoke result metric](DEPLOYMENT.md#smoke-result-metric)).

**First checks.**

1. Find the failed run: the person or pipeline that ran `deploy.sh` for this environment shortly before the alarm. Its output names each failed check (`failed check: <name>: <error>`), and `deployment-smoke-report.json` (a build artifact in `buildspec-deploy.yml` and the Deploy workflow) holds the full report. `deployment-manifest.json` records `smoke` as `failed` or `not_configured`.
2. Read which check failed. The checks are Cognito auth, the project subscription authorizer (a negative probe), a chat round-trip, a tool run, the Echo Demo workflow and the blueprint catalog (`backend/scripts/smoke/README.md`).
3. If the output says a stack output or fixture variable is missing, no check ran: see the likely causes below.
4. Compare the failure with the other alarms of the same time window, for example [citadel-appsync-5xx](#citadel-appsync-5xx) and [citadel-workflow-node-failure](#citadel-workflow-node-failure). A real regression usually shows in them as well.

**Likely causes.**

- A defect in the release that was just deployed: a broken connect-time authorizer, chat path, tool run or workflow.
- The smoke fixtures: the smoke user's password changed or expired, `SMOKE_PROJECT_ID` or `SMOKE_ECHO_WORKFLOW_ID` names a record that no longer exists, or the smoke echo tool record is `PENDING_APPROVAL` in an environment without registry auto-approval (see [Smoke fixture approval](DEPLOYMENT.md#smoke-fixture-approval)).
- `not_configured`: `SMOKE_USERNAME`, `SMOKE_PASSWORD`, `SMOKE_PROJECT_ID` or `SMOKE_ECHO_WORKFLOW_ID` was not set for an environment other than `dev` or `test`. Nothing was probed.
- A timeout: the environment was still settling after the deploy (cold starts, a slow model call). Re-run the smoke before concluding that the release is broken.

**Remediation.** The stacks stay deployed: CloudFormation had already committed them. Fix forward with a new deploy, or redeploy the previous commit with the Rollback workflow (`.github/workflows/rollback.yml`). To re-check without deploying, run `npm run smoke --prefix backend` with the environment the smoke needs (`backend/scripts/smoke/README.md`); that run publishes no metric. Only a deploy that runs the smoke publishes `SmokeFailed` 0, and the alarm returns to OK by itself after one period with no new failure, so an OK alarm does not prove the release is verified. Check the manifest (`smoke: passed`) before closing the incident.

**Escalation.** Record the failed check names, the commit and the environment. The platform on-call engineer owns the fix-forward or rollback decision. A failing authorizer probe (the negative subscription check) goes to the security owner before the environment is used again.

<a id="a-skipped-smoke-citadel-deploy-smokeskipped"></a>

### A skipped smoke (`Citadel/Deploy SmokeSkipped`)

No alarm reads this metric. Use it to tell "the last deploy had no failure" from "the last deploy had no smoke". `deploy.sh` publishes one datapoint of `Citadel/Deploy` `SmokeSkipped` (Count, dimension `Environment`) per deploy whose smoke was skipped or ran: 1 when the smoke was skipped, 0 when it ran (passed or failed). Only `dev` and `test` skip. A skip means `SMOKE_USERNAME`, `SMOKE_PASSWORD`, `SMOKE_PROJECT_ID` or `SMOKE_ECHO_WORKFLOW_ID` was unset in the shell that ran `deploy.sh`; the warning names the missing variables, and `deployment-manifest.json` records `smoke` as `skipped`. Nothing was probed, so `citadel-deploy-smoke-failed-<env>` has no datapoint and stays OK. `SMOKE_TOOL_ID` is optional (default `smoke-echo-tool`) and never causes a skip. Outside `dev` and `test` a missing variable fails the run instead (`not_configured`, `SmokeFailed` 1, no `SmokeSkipped` datapoint).

To turn a skip into a smoke, export the four variables before the next deploy (`backend/scripts/smoke/README.md` lists the variables and the fixtures they name). To see the history, graph `Citadel/Deploy` `SmokeSkipped` for the environment (maximum, 5 minute period): a datapoint of 1 is a deploy with no smoke. `--no-verify`, a frontend-only or single-stack deploy and `--dry-run` publish nothing, as for `SmokeFailed`. The publish is best effort and needs the same `cloudwatch:PutMetricData` permission for the `Citadel/Deploy` namespace.

<a id="citadel-governance-notifier-outcome-write-failure"></a>

## citadel-governance-notifier-outcome-write-failure

**Symptom.** `Citadel/Governance NotifierOutcomeWriteFailure` reached 1 or more. The governance notifier delivered a governance event (over WebSocket and, for CRITICAL tier, the SNS backstop) but failed to write its durable outcome-audit row. The event was delivered; the audit record is missing. This is an audit-completeness problem, not a missed notification.

**First checks.**

1. In the governance notifier's log group, search for `NotifierOutcomeWriteFailure` and read the DynamoDB error (conditional check, throttling, access denied) and the event id.
2. Check the governance outcome table's write throttle metrics in the DynamoDB console.
3. Check `citadel-governance-notifier-dlq` depth; a DLQ message means the delivery itself also failed and [citadel-dlq-not-empty](#citadel-dlq-not-empty) applies instead.

**Likely causes.**

- Write throttling on the outcome table during a burst of findings.
- IAM drift removing the notifier's write grant.
- A schema or key change making the outcome write fail validation.

**Remediation.**

1. Restore the grant or capacity.
2. Reconstruct the missing audit rows from the notifier logs (each failure log line carries the event id and delivery outcome) and insert them with the governance admin tooling, so the audit trail stays complete.
3. Redeploy if a code change caused the failure.

**Escalation.** Record the event ids with missing audit rows and whether they were backfilled. The platform on-call engineer fixes the write path; the governance lead decides whether the audit gap needs to be disclosed in the program review.

<a id="citadel-auto-rollback-finding-write-failure"></a>

## citadel-auto-rollback-finding-write-failure

**Symptom.** `Citadel/Governance AutoRollbackFindingWriteFailure` reached 1 or more. The auto-rollback evaluator moved a release pointer back, and the move is recorded in the release history row, but writing the analyst-facing GovernanceFinding failed. The rollback happened; the finding that explains it to analysts is missing.

**First checks.**

1. Read the release history for the pointer that moved (see [RELEASE_RUNBOOK.md section 8](RELEASE_RUNBOOK.md#8-reading-history--what-ran-in-prod-on-date-d-g6)) to confirm the move and the metric that triggered it.
2. In the auto-rollback evaluator's log group, search for `AutoRollbackFindingWriteFailure` for the DynamoDB error and the release ids.
3. Check the governance findings table for write throttling.

**Likely causes.**

- Write throttling or IAM drift on the findings table.
- A finding payload exceeding the item size limit (large metric snapshots).

**Remediation.** Follow [RELEASE_RUNBOOK.md section 17](RELEASE_RUNBOOK.md#17-automated-metric-driven-rollback-auto-rollback-evaluator) for the auto-rollback contract, then create the missing finding manually from the history row and the log line so analysts can see why the rollback happened. Fix the underlying write failure and redeploy.

**Escalation.** Record the release ids involved, the metric that triggered the rollback, and the backfilled finding id. The platform on-call engineer backfills; the release owner reviews the rollback itself.

<a id="citadel-projectresolver-errors"></a>

## citadel-ProjectResolver-errors

**Symptom.** The ProjectResolver Lambda reported 5 or more errors in 5 minutes. Project CRUD and listing GraphQL operations fail.

**First checks.** Run the shared Lambda error query against the ProjectResolver function's log group, then follow the steps in [citadel-\<Function\>-errors](#citadel-function-errors). Check [citadel-Projects-read-throttles](#citadel-table-read-throttles) in the same window.

**Likely causes, Remediation, Escalation.** Same as [citadel-\<Function\>-errors](#citadel-function-errors); the projects service owner decides on rollback of the projects stack.

<a id="citadel-projectresolver-throttles"></a>

## citadel-ProjectResolver-throttles

**Symptom.** Lambda throttled 3 or more ProjectResolver invocations in 5 minutes.

**First checks, Likely causes, Remediation, Escalation.** Same as [citadel-\<Function\>-throttles](#citadel-function-throttles); the projects service owner approves quota changes for the projects stack.

<a id="citadel-eval-drift"></a>

## citadel-eval-drift

**Symptom.** `Citadel/EvalDrift DriftDelta` (maximum per hour) stayed above 0.15 for 3 consecutive hours. Live agent output quality, as scored by the eval judge, has moved away from the baseline for at least one agent and dimension.

**First checks.**

1. In the eval-drift-detector Lambda's log group, find the breaching `(agentId, dimension)` pair:

   ```
   fields @timestamp, agentId, dimension, driftDelta
   | filter driftDelta > 0.15
   | sort @timestamp desc
   ```

2. Open the governance UI and review recent GovernanceFinding rows with `category = eval-drift`.
3. Inspect the EvalProdSamples for the affected agent to see concrete outputs that scored low.
4. Check for a release pointer move or a model change for that agent in the preceding day ([RELEASE_RUNBOOK.md](RELEASE_RUNBOOK.md), [MODEL_SELECTION.md](MODEL_SELECTION.md)).
5. Check whether [citadel-eval-judge-errors](#citadel-eval-judge-errors) fired; missing scores can distort the delta.

**Likely causes.**

- A new agent release or prompt change degraded quality.
- The underlying Bedrock model changed behaviour or was swapped by the model resolver fallback.
- Input distribution shift (new customer, new document types).
- A judge problem rather than an agent problem.

**Remediation.**

1. If a release caused it, roll the agent's pointer back per [RELEASE_RUNBOOK.md section 13](RELEASE_RUNBOOK.md#13-rollback-distinct-operation--not-built-here); if auto-rollback is enabled, confirm whether it already acted (section 17).
2. If the model changed, pin the previous model in the model-selection UI.
3. If the judge is at fault, fix the judge and re-score before taking action on the agent.

**Escalation.** Record the agent id, dimension, delta, and the suspected cause. The eval owner confirms the drift is real; the release owner decides on rollback.

<a id="citadel-workflow-node-failure"></a>

## citadel-workflow-node-failure

**Symptom.** The Metrics Insights expression `SELECT SUM("NodeFailure") FROM SCHEMA("Citadel/Workflows", WorkflowId, AgentId)` returned 1 or more in at least one of 3 periods. A workflow node reached a terminal failure after exhausting its retries.

**First checks.**

1. In the CloudWatch metrics console, run the same Metrics Insights query grouped by `WorkflowId` and `AgentId` to identify the failing workflow and agent.
2. Open the failing execution in the trace viewer (`/traces/by-execution`) and read the fault annotation on the failing node span ([OBSERVABILITY.md](OBSERVABILITY.md), [TRACING_RUNBOOK.md](TRACING_RUNBOOK.md)).
3. Check depth on all `citadel-*-dlq-*` queues, starting with `citadel-worker-agent-dlq`.
4. Run the shared Lambda error query against the worker agent wrapper's log group for the execution's `runId`.

**Likely causes.**

- The worker for that node is failing (see [citadel-worker-errors](#citadel-worker-errors)).
- A node's retry budget is too small for a flaky downstream.
- The node's input from an upstream node does not match its contract after a blueprint edit.

**Remediation.**

1. Fix the worker or the blueprint; the execution detail sheet shows the node's inputs and outputs for comparison ([WORKFLOW_USER_GUIDE.md](WORKFLOW_USER_GUIDE.md)).
2. Redrive any parked messages per [runbooks/DLQ_REDRIVE.md](runbooks/DLQ_REDRIVE.md) once fixed.
3. Re-run the workflow from the app's Workflows tab.

**Escalation.** Record the `WorkflowId`, `AgentId`, `executionId` and the fault message. The platform on-call engineer triages; the app owner decides whether to re-run.

<a id="citadel-workflow-queue-wait"></a>

## citadel-workflow-queue-wait

**Symptom.** `SELECT MAX("NodeQueueWaitMs") FROM SCHEMA("Citadel/Workflows", WorkflowId, AgentId)` exceeded 30000 ms (30 seconds) for 3 consecutive 5 minute periods. Nodes are waiting too long between being scheduled and starting on a worker. Workflows are slow but not failing.

**First checks.**

1. In the Lambda console, check the agent runner's `Throttles` and `ConcurrentExecutions` against its reserved concurrency of 10, and the worker's `ConcurrentExecutions` against the queue's maximum concurrency of 8. The worker function itself has no reserved concurrency.
2. Check the worker dispatch SQS queue's `ApproximateNumberOfMessagesVisible` and `ApproximateAgeOfOldestMessage`.
3. Check worker `Duration`; long-running nodes hold concurrency and starve the queue.
4. Group the Metrics Insights query by `WorkflowId` to see whether one workflow is monopolising workers.

**Likely causes.**

- The cap is reached: at most 8 runs go at once (the worker queue's maximum concurrency, below the agent runner's reserved concurrency of 10), and a ninth waits in the queue.
- A burst of workflow runs (bulk publish or a scheduled fan-out).
- Slow downstream tools stretching node duration.
- Bedrock throttling making each node slower.

**Remediation.**

1. Raise the agent runner's reserved concurrency and the worker queue's maximum concurrency together, keeping the queue's value two below the runner's (`backend/lib/arbiter-stack.ts`). The reservation takes its amount from the account's unreserved pool, and AWS keeps 100 unreserved, so the account's concurrency quota must be at least 100 more than the sum of all reservations; request an increase first if it is not.
2. If one workflow is the hog, pause it from its app until load subsides.
3. Address the slow downstream dependency.

**Escalation.** Record the peak queue age, worker concurrency, and the workflows involved. The platform on-call engineer can raise concurrency; the arbiter service owner approves account-level quota requests.

<a id="citadel-appsync-5xx"></a>

## citadel-appsync-5xx

**Symptom.** AppSync returned 5 or more 5XX errors in a 5 minute period. Resolvers are failing server-side; users see generic errors across the UI.

**First checks.**

1. In the AppSync API's log group, find the failing fields:

   ```
   fields @timestamp, fieldName, parentType, errors.0.message
   | filter ispresent(errors.0.message)
   | stats count(*) by fieldName
   | sort count desc
   ```

2. Open X-Ray for the failing field's resolver to see which Lambda or data source threw ([TRACING_RUNBOOK.md](TRACING_RUNBOOK.md)).
3. Check the corresponding per-function error alarm ([citadel-\<Function\>-errors](#citadel-function-errors), [citadel-ProjectResolver-errors](#citadel-projectresolver-errors)).
4. Check for a backend deploy in the last hour.

**Likely causes.**

- A resolver Lambda is erroring or timing out.
- A DynamoDB table is throttling ([citadel-\<Table\>-read-throttles](#citadel-table-read-throttles)).
- A deploy introduced a resolver mapping or schema mismatch.

**Remediation.**

1. If a deploy caused it, roll back per [RELEASE_RUNBOOK.md](RELEASE_RUNBOOK.md).
2. Otherwise fix the failing resolver using [RESOLVER_GUIDE.md](RESOLVER_GUIDE.md) and the underlying alarm's section.

**Escalation.** Record the failing fields and the resolver's first failing request id. The platform on-call engineer triages; the backend service owner decides on rollback.

<a id="citadel-dlq-not-empty"></a>

## citadel-dlq-not-empty

**Symptom.** The summed visible message count across the dedicated consumer DLQs reached 1 or more. Queues covered: `citadel-worker-agent-dlq`, `citadel-fabricator-dlq`, `citadel-governance-graph-snapshot-on-change-dlq`, `citadel-governance-finding-fanout-dlq`, `citadel-governance-notifier-dlq`, `citadel-registry-sync-dlq`, `citadel-eval-dispatch-dlq`. A consumer exhausted retries on at least one event.

**First checks.**

1. In the SQS console, filter queues by `citadel-` and `-dlq-` and find the one with a non-zero visible count.
2. Poll (do not delete) one message and read its envelope to identify the event type, `runId` and source.
3. Run the shared Lambda error query against the owning consumer's log group for the same `runId`.

**Likely causes.** Consumer code error, downstream dependency failure, permission drift, or a malformed event from a producer.

**Remediation.** Follow [runbooks/DLQ_REDRIVE.md](runbooks/DLQ_REDRIVE.md) end to end: alarm triage entry point (section 1), queue inventory to owning consumer (section 2), the per-consumer redrive matrix (section 3), redrive mechanics (section 4), verification (section 5). Fix the handler before redriving.

**Escalation.** Record the queue, message count, event types, and the redrive decision. The platform on-call engineer redrives SAFE consumers; NEEDS-RECONCILE consumers need the owning service owner's approval, as listed in the matrix.

<a id="citadel-dlq-not-empty-shared"></a>

## citadel-dlq-not-empty-shared

**Symptom.** The summed visible message count across the per-stack shared async DLQs reached 1 or more. Queues covered: `citadel-arbiter-async-dlq`, `citadel-backend-async-dlq`, `citadel-telemetry-async-dlq`, `citadel-governance-async-dlq`, `citadel-registry-async-dlq`, `citadel-projects-async-dlq`, `citadel-services-async-dlq`. These queues are shared by several EventBridge consumers in a stack, so the queue name alone does not identify the failing handler.

**First checks.**

1. Find the non-zero queue in the SQS console and poll one message.
2. Read the raw EventBridge event envelope (`detail-type`, `source`) to identify the owning consumer using the inventory in [runbooks/DLQ_REDRIVE.md section 2](runbooks/DLQ_REDRIVE.md#2-queue-inventory--owning-consumer) and the event catalog in [EVENTBRIDGE_CATALOG.md](EVENTBRIDGE_CATALOG.md).
3. Run the shared Lambda error query against that consumer's log group.

**Likely causes.** Same as [citadel-dlq-not-empty](#citadel-dlq-not-empty), plus EventBridge target invocation failures (target Lambda throttled or missing permission for the rule).

**Remediation.** Follow [runbooks/DLQ_REDRIVE.md](runbooks/DLQ_REDRIVE.md): identify the owning consumer from the envelope, check its SAFE or NEEDS-RECONCILE classification in the matrix (section 3), fix the cause, then redrive (section 4) and verify (section 5).

**Escalation.** Record the queue, the `detail-type`s found, the owning consumer, and the redrive decision. The platform on-call engineer redrives SAFE consumers; the owning service owner approves NEEDS-RECONCILE redrives.

<a id="citadel-cost-reconciler-stalled"></a>

## citadel-cost-reconciler-stalled

This is the only alarm that treats missing data as breaching. Absence of the metric is the failure.

**Symptom.** `Citadel/CostReconciler WindowsReconciled` (sum per hour) was below 1 for 3 consecutive hours. The cost-ledger reconciler, which runs hourly and matches estimated Bedrock spend against actuals, has not completed in 3 hours. Cost figures in the UI and budget alerts are stale.

**First checks.**

1. Check the `citadel-cost-ledger-reconciler` Lambda's log group with the shared Lambda error query; also check whether it was invoked at all (`filter @type = "START"`).
2. In EventBridge, confirm the reconciler's hourly schedule rule is enabled and shows recent successful invocations.
3. Check the function's `Throttles` and `Duration` metrics; a reconciler that times out does not emit the metric.
4. Check whether CloudWatch metric publishing itself failed (`PutMetricData` access denied in the logs).

**Likely causes.**

- The schedule rule was disabled or removed by a deploy.
- The reconciler times out on a large ledger window.
- Cost Explorer or Bedrock usage API access denied or throttled.
- The function errored on a malformed ledger row.

**Remediation.**

1. Re-enable the schedule rule if it is disabled.
2. Fix the error or raise the timeout, deploy via the release path, and invoke the function manually once to catch up the backlog.
3. Confirm `WindowsReconciled` returns within the next hour. See [COST_QUERY.md](COST_QUERY.md) for how the ledger is consumed.

**Escalation.** Record the gap duration and the number of windows reconciled on catch-up. The platform on-call engineer fixes the schedule or function; the finance or cost owner decides whether reports for the gap need re-publication.

<a id="citadel-cost-drift-high"></a>

## citadel-cost-drift-high

**Symptom.** `Citadel/CostReconciler AbsEstimateDriftPct` (maximum per hour) exceeded 25 percent for 3 consecutive hours. The ledger's estimated Bedrock cost and the actual billed cost disagree by more than a quarter. Budget alerts and per-app cost figures are unreliable.

**First checks.**

1. In the `citadel-cost-ledger-reconciler` log group, find the reconciliation summary lines and read the per-model drift breakdown and the `UnmatchedLedgerModels` list.
2. Check the model catalog for pricing freshness: when did the daily catalog sync last run, and does every model in the ledger have a price ([MODEL_SELECTION.md](MODEL_SELECTION.md))?
3. Check whether a new model id appeared in ledger rows (a new cross-region inference profile, or a model added via the admin UI) that the catalog does not price.

**Likely causes.**

- Model catalog pricing is stale or missing for a model in use.
- Token counting in the ledger undercounts (for example, cached or batch pricing not modelled).
- Bedrock billing reports lag, which inflates drift at the start of a billing window.
- Usage outside the ledger's view (direct Bedrock calls not attributed to a `runId`).

**Remediation.**

1. Run the catalog sync or add the missing price, then let the next reconciliation window recompute.
2. If a model is unmatched, map it in the catalog so ledger rows attribute correctly.
3. If drift is a billing lag artefact, wait one more window before changing anything; note it in the incident record.

**Escalation.** Record the drift percentage, the unmatched models, and the catalog fix applied. The platform on-call engineer fixes the catalog; the cost owner decides whether published cost figures need correction.

<a id="citadel-model-prices-stale"></a>

## citadel-model-prices-stale

This alarm treats missing data as breaching. Absence of the metric is the failure.

**Symptom.** `Citadel/CostReconciler ModelPricesRefreshed` (sum per day) was below 1 for 3 consecutive days. The daily model-catalog sync (`ModelCatalogSyncFunction`) publishes one datapoint, the number of catalog rows it priced from the AWS Price List API, after every run that read the API and wrote the catalog. A run whose price step failed publishes nothing and leaves every price as it was, so the catalog keeps its last prices and nothing is guessed. The prices drift from the AWS price list, and a new model stays on its flagged placeholder. A run that read the API but priced no model publishes 0 and counts as well. A new environment, and a deploy that first creates the alarm, start with no datapoint, so the alarm is in ALARM from its first evaluation until the first successful run (within 24 hours); that is expected and clears by itself.

**First checks.**

1. Open the log group of `ModelCatalogSyncFunction` and find the line `[model-catalog-sync] price step skipped (<reason>)` of the last runs. The run's summary line, `[model-catalog-sync] summary:`, carries `"pricing":{"status":"failed","reason":"<reason>"}` or `"pricing":{"status":"ok","priced":<n>,"stale":<n>}`.
2. Read the reason: `client_error` (the call failed: look at the message, for example `AccessDeniedException` or a throttling error), `empty` (the API answered with no items for the region), `call_cap` (more than 30 calls were needed), `timeout` (a call took over 15 seconds or the step used its 90 seconds), `unreadable_items` (the API returned items and the reader skipped every one: see the line `price step: <n> of <m> price items skipped for a wrong type` and the item type the SDK now returns), `no_region` (the function has no `AWS_REGION`).
3. If the status is `ok` with `"priced":0`, the API answered and no model matched. First look for the line `[model-catalog-sync] price step: <n> of <m> price items skipped for a wrong type`: it means the reader refused items of a type it does not take (the SDK returns each item as a lazy JSON string object, which the reader accepts; a number, null or plain object it does not). Without that line, check the join (a Bedrock model name that no longer equals the API's `model` attribute) and the alias file.
4. Check that the schedule rule `ModelCatalogSyncRule` is enabled and that the function was invoked at all (`filter @type = "START"`); a function that times out or fails before the price step also publishes nothing. Failed runs also land in `citadel-backend-async-dlq`.

**Likely causes.**

- The role lost `pricing:GetProducts` (a deploy changed the policy) or a service control policy denies the Price List API. The endpoint is `us-east-1`, so a policy that limits regions must allow `pricing:GetProducts` there.
- The Price List API is slow or throttled, or egress to its endpoint is blocked.
- The region has more price items than 30 calls of 100 can read (`call_cap`): the cap is `MAX_PRICE_LIST_CALLS` in `backend/src/lambda/utils/aws-price-list.ts`.
- AWS changed item attributes (for example the feature or token-kind text), so no item passes the plain on-demand filter and every model is reported without a match.

**Remediation.**

1. Fix the cause the log names. A code change (the cap, the filter, an alias) goes through the release path.
2. After the fix, run `syncModelCatalog` once (the admin mutation) or wait for the next scheduled run, and confirm a `ModelPricesRefreshed` datapoint of 1 or more and `"pricing":{"status":"ok"}` in the log.
3. In the meantime nothing needs to be edited by hand: every row keeps its last price. A row that must be corrected now can be set by an operator (`pricingSource: operator`), which the sync never changes. Do not edit a price to silence the alarm.

**Escalation.** Record the failure reason, the number of days without a refresh and the fix. The platform on-call engineer fixes the grant, the schedule or the code; the cost owner decides whether cost figures for the gap need a note. See [MODEL_SELECTION.md](MODEL_SELECTION.md#price-list-api).

<a id="citadel-role-gate-mode-unresolved"></a>

## citadel-role-gate-mode-unresolved

**Symptom.** The sum of `Citadel/Authz RoleGateModeUnresolved` across the reasons `ssm_error`, `invalid_value` and `not_configured` was 1 or more in a 5 minute period. A role gate could not read its mode parameter `/citadel/authz/role-gate/<ENVIRONMENT>` and failed closed to `strict`. Writes to projects, workflows, tool configs and executions from roles without the permission are refused with `UnauthorizedError` or `Access denied` until the parameter is readable again. Missing data does not breach, because a healthy gate emits nothing.

**First checks.**

1. Check that the parameter exists: `aws ssm get-parameter --name /citadel/authz/role-gate/<ENVIRONMENT> --query Parameter.Value --output text`. `ParameterNotFound` is the usual cause after a deploy.
2. Read the `Reason` dimension in the `Citadel/Authz` namespace. `ssm_error` covers `ParameterNotFound` and `AccessDeniedException`, `invalid_value` means the value is not `permissive`, `shadow` or `strict`, and `not_configured` means a Lambda has no `ROLE_GATE_PARAMETER` environment variable.
3. Search the resolver log groups for the `role_gate_mode_unresolved` log line. It carries the reason, the parameter name and, for `ssm_error`, the raw SDK error.

**Likely causes.**

- The parameter is absent. A migration or first deploy of the seed-if-absent change removed it (see "Existing environments" in the role gate section below), or it was deleted by hand.
- The parameter holds a value outside the allowlist.
- The Lambda role lost its `ssm:GetParameter` grant on the parameter.
- A function shipped without `ROLE_GATE_PARAMETER`.

**Remediation.** Follow [Role gate: flip to strict, roll back and metrics](#role-gate-strict-flip). To restore a missing or invalid parameter, write the intended mode back, for example `aws ssm put-parameter --name /citadel/authz/role-gate/<ENVIRONMENT> --type String --value shadow --overwrite`; use the value recorded before the deploy when there is one. If the parameter is present and valid, restore the role's `ssm:GetParameter` grant or the `ROLE_GATE_PARAMETER` variable. The metric stops within one retry window (30 seconds per container) and the alarm returns to OK after the next 5 minute period with no datapoint.

**Escalation.** Record the reason, how long the gate read `strict`, and which writes were refused in the window (`role_gate_denied` log lines with `"mode":"strict"`). The platform on-call engineer restores the parameter; the owner of the affected projects decides whether refused writes need to be re-run.

<a id="citadel-live-membership-mode-unresolved"></a>

## citadel-live-membership-mode-unresolved

**Symptom.** The sum of `Citadel/Authz LiveMembershipModeUnresolved` across the reasons `ssm_error`, `invalid_value` and `not_configured` was 1 or more in a 5 minute period. A reader could not read the live-membership mode parameter `/citadel/authz/live-membership/<ENVIRONMENT>` and fell back to the last known good value, or to `shadow` when there is none. Unlike the role gate, the fallback is the weaker mode: the live-role check and the role gate's live role are logged and counted but not enforced, so a `strict` flip has silently stopped applying. Nothing is refused because of this alarm, which is why it pages. Missing data does not breach, because a healthy reader emits nothing.

**First checks.**

1. Check that the parameter exists and what it holds: `aws ssm get-parameter --name /citadel/authz/live-membership/<ENVIRONMENT> --query Parameter.Value --output text`. `ParameterNotFound` is the usual cause after a deploy.
2. Read the `Reason` dimension in the `Citadel/Authz` namespace. `ssm_error` covers `ParameterNotFound` and `AccessDeniedException`, `invalid_value` means the value is not `permissive`, `shadow` or `strict`, and `not_configured` means a Lambda has no `LIVE_MEMBERSHIP_PARAMETER` environment variable.
3. Search the resolver log groups for `live-membership-mode: mode unresolved`. The line carries the reason and the mode in use; an `ssm_error` is preceded by the raw SDK error.
4. If the parameter was `strict` before, treat the window as one in which live-membership enforcement was off. The `live_role_divergence` and `LiveAuthzDenied` series show what it would have decided.

**Likely causes.**

- The parameter is absent. The first deploy of the seed-if-absent change removed it (see [Mode parameters after a deploy](#mode-parameters-after-deploy)), or it was deleted by hand.
- The parameter holds a value outside the allowlist.
- The Lambda role lost its `ssm:GetParameter` grant on the parameter.
- A function shipped without `LIVE_MEMBERSHIP_PARAMETER`.

**Remediation.** Write the intended mode back: `aws ssm put-parameter --name /citadel/authz/live-membership/<ENVIRONMENT> --type String --value <recorded value, or shadow> --overwrite --region <region>`. Use the value recorded before the deploy when there is one (`deployment-mode-parameters.json`). If the parameter is present and valid, restore the role's `ssm:GetParameter` grant or the `LIVE_MEMBERSHIP_PARAMETER` variable. Warm containers re-read within 30 seconds of a failure and 300 seconds of a good read; the alarm returns to OK after the next 5 minute period with no datapoint. The flip procedure is in [Role gate: flip to strict, roll back and metrics](#role-gate-strict-flip) (section Live role), and the go-live table is in [GOVERNANCE_ROLLOUT_RUNBOOK.md](GOVERNANCE_ROLLOUT_RUNBOOK.md#go-live-mode-parameters).

**Escalation.** Record the reason, how long the reader fell back, and the mode the parameter held before. The platform on-call engineer restores the parameter; the security owner decides whether writes accepted while a `strict` flip was not applying need review.

<a id="citadel-platform-admin-cross-org-write"></a>

## citadel-platform-admin-cross-org-write

**Symptom.** The sum of `Citadel/Authz PlatformAdminCrossOrgAccess` with dimension `Access` = `write` was 1 or more in a 5 minute period. A platform admin (Cognito group `admin`) changed, or started a change to, a row or project of an organisation other than its own. Since CIT-657 PRs 4 to 6 the role-gate mode `strict` refuses such a write before it happens and emits no `PlatformAdminCrossOrgAccess` metric for it, so under `strict` this alarm firing means a write path the confinement does not cover: open a finding with the `site`. Under `shadow` or `permissive` the write goes through, `PlatformAdminWriteWouldBlock` counts it too, and this alarm is the audit signal that makes each use visible (ADR 0003, group (c); `docs/RISK_REGISTER.md` RR-08). Reads use the same metric with `Access` = `read` and do not alarm. Missing data does not breach: a platform where no admin writes across organisations emits nothing.

**First checks.**

1. Find the log lines. Filter the log groups of the resolvers (or Logs Insights over `/aws/lambda/*`) for `platform_admin_cross_org_access` with `access` = `write`. Each line carries `site`, `access`, `callerOrg`, `targetOrgs` and `targetOrgCount`, never row content. `site` is the file name and function, for example `integration-resolver#createIntegration`; the row of `backend/test/fixtures/platform-admin-sites.json` with that file and function names the operation.
2. Compare `callerOrg` and `targetOrgs`. A `callerOrg` of `null` is an admin whose token carries no organisation claim (an admin without a membership row, such as one seeded before CIT-857), so every organisation it touches is another one.
3. Match the time to a person and a reason: the AppSync request id in the same log stream gives the caller's identity in the resolver logs, and an incident or a support ticket usually explains an intended use.
4. Check the `Site` series (`Citadel/Authz PlatformAdminCrossOrgAccess`, dimensions `Site` and `Access`) for a burst on one site, which points at a script or a UI loop and not at one operator.

**Likely causes.**

- An intended platform action: an incident response, a support fix, a seeded admin completing a tenant's setup.
- A platform admin using the UI under the "All Organizations" view and saving a row it can see.
- A script or integration test running with the admin token against a real tenant.
- A stolen or misused admin token. This is the case the alarm exists for.

**Remediation.** There is nothing to roll back: the alarm records a use that the code allowed. Since CIT-657 PR 4 and PR 5 a platform admin write on another organisation's row (`assertRowOrg`) or Project (`assertProjectAccess`, `assertProjectOrgAccess`) is allowed only while the role-gate mode is `shadow` or `permissive` (`PlatformAdminWriteWouldBlock` counts the same writes); under `strict` it is refused and does not raise this alarm. If the use was not intended, treat the admin token as exposed: disable the user (`aws cognito-idp admin-disable-user`), revoke its sessions (`admin-user-global-sign-out`), and review what the site changed from the resolver logs and from CloudTrail for the AWS calls it made. The alarm returns to OK after the next 5 minute period with no datapoint.

**Escalation.** Record the site, the two organisations and the reason. The security owner decides whether the target organisation is told. Confinement of these writes to the admin's own organisation is staged under the role-gate mode: `assertRowOrg` since PR 4, the project helpers since PR 5, the resolver-local writes in a later pull request of CIT-657, which this alarm helps schedule.

<a id="citadel-release-dispatch-would-block"></a>

## citadel-release-dispatch-would-block

**Symptom.** The sum of `Citadel/Workflows ReleaseDispatchWouldBlock` on the mode-only series (dimension `ReleaseDispatchMode` = `shadow` or `permissive`) was 1 or more in a 15 minute period. The release gate (Supervisor step 5b and Step Runner `_check_release_gate`) runs in its own mode, the SSM parameter `/citadel/governance/release-gate/<ENVIRONMENT>`, and that mode is not `strict`. A dispatch went ahead that `strict` would have refused: the agent has no release pointer for the dispatching organisation and environment, or the pointer lookup failed. Nothing was refused. The alarm says that flipping the parameter to `strict` now would refuse live traffic. Missing data does not breach: a gate in `strict` emits `ReleaseDispatchRefused` instead, and a platform with no dispatches emits nothing.

The counter also counts agents that predate the cutoff. In `shadow` every dispatch with no pointer emits it, grandfathered or not, because the gate does not apply the cutoff to the metric. In an environment whose agents have no pointers the alarm therefore stays in ALARM, which is the expected state until pointers exist or the operator decides to stay in `shadow`. It is not a fault.

**First checks.**

1. Read the mode: `aws ssm get-parameter --name /citadel/governance/release-gate/<ENVIRONMENT> --query Parameter.Value --output text`. `shadow` is the seed outside production; production seeds `strict` and does not raise this alarm.
2. Find which workflows: in CloudWatch namespace `Citadel/Workflows`, graph `ReleaseDispatchWouldBlock` by `WorkflowId` (dimensions `ReleaseDispatchMode`, `WorkflowId`). `ReleaseDispatchEvaluated` with `ReleaseDispatchOutcome` = `proceed` is the total the gate saw.
3. Find which agents: the metric has no agent dimension, so take the agents those workflows dispatch and count the ones created at or after `/citadel/governance/effective_at/<ENVIRONMENT>` (or with no `createdAt`) that have no row in `EnvironmentReleasePointersTable` for the organisation and environment ([RELEASE_RUNBOOK.md, section 11](RELEASE_RUNBOOK.md#11-arbiter-env-scoped-dispatch-g3)). Those are the agents `strict` would refuse.
4. Check `GovernanceModeUnresolved` is 0. An unreadable release-gate parameter reads `strict` and is counted there (`Reason` = `ssm_error` or `invalid_value`), so a gate that unexpectedly refuses is a different case: see [citadel-governance-mode-unresolved](#citadel-governance-mode-unresolved).

**Likely causes.**

- The environment is new or the gate is newly deployed and no agent has a release pointer yet.
- A new agent was created after the cutoff and has not been cut and promoted.
- A seeded agent (`fabricator`, `demo-echo-agent`, `demo-router-agent`) that no organisation can cut a release for.

**Remediation.** Cut and promote a release for each agent that must keep running ([RELEASE_RUNBOOK.md](RELEASE_RUNBOOK.md)), or decide in the change ticket to stay in `shadow`. When the counter is explained, flip the gate: `aws ssm put-parameter --name /citadel/governance/release-gate/<ENVIRONMENT> --type String --value strict --overwrite --region <region>`. A warm container sees it within 5 minutes (300 second cache). To roll back, write `shadow` with the same command. The alarm returns to OK after the next 15 minute period with no would-block datapoint.

**Escalation.** Record the workflows and agents that would be refused. The platform on-call engineer decides between cutting releases and staying in `shadow`; the owner of the environment signs off the flip to `strict`.

<a id="citadel-separation-of-duties-would-block"></a>

## citadel-separation-of-duties-would-block

**Symptom.** The sum of `Citadel/Authz SeparationOfDutiesWouldBlock` (no dimension) was 1 or more in a 15 minute period. The rule that the requester of an execution specification, and the author of a release promoted under strict governance, may not approve it runs in its own mode, the SSM parameter `/citadel/governance/separation-of-duties/<ENVIRONMENT>`, and that mode is `shadow` or `permissive`. An approval went through that `strict` would have refused. Nothing was refused. The alarm says that flipping the parameter to `strict` now would refuse someone's real work. Missing data does not breach: in `strict` the metric `SeparationOfDutiesRefused` is emitted instead and has no alarm, and a platform where nobody approves their own work emits nothing.

**First checks.**

1. Read the mode: `aws ssm get-parameter --name /citadel/governance/separation-of-duties/<ENVIRONMENT> --query Parameter.Value --output text`. `shadow` is the seed outside production; production seeds `strict` and does not raise this alarm.
2. Find which path: in CloudWatch namespace `Citadel/Authz`, graph `SeparationOfDutiesWouldBlock` by `Path` (`execution_spec` or `release_promotion`).
3. Find who and what: search the log groups of `ExecSpecResolverFunction` and `EnvironmentReleasePointerResolverFunction` for `separation_of_duties_would_block`. Each line names the path, the specification or release id and the user id (`userId`).
4. Count the eligible approvers of each organisation involved: the `admin` and `architect` rows of `UserOrgMembership` (index `orgName-index`). An organisation with one eligible approver cannot approve its own work under `strict`; a platform admin cannot write to another organisation's project under the role gate (`strict`), so it is no second approver there.
5. Check `SeparationOfDutiesModeUnresolved` is 0. An unreadable parameter reads `strict` and is counted there (`Reason` = `ssm_error`, `invalid_value` or `not_configured`), so approvals that are unexpectedly refused are a different case.

**Likely causes.**

- A single approver in an organisation approves what they created or cut. Add a second approver (`assignUserRole`) before flipping.
- A test or demo organisation approves its own specifications.
- A seeded or scripted release flow authored and approved by one identity.

**Remediation.** Give each organisation that approves a second eligible approver, or decide in the change ticket to stay in `shadow`. When no would-block datapoint is left unexplained over the soak window, flip the rule: `aws ssm put-parameter --name /citadel/governance/separation-of-duties/<ENVIRONMENT> --type String --value strict --overwrite --region <region>`. A warm container sees it within 5 minutes (300 second cache). To roll back, write `shadow` with the same command. The alarm returns to OK after the next 15 minute period with no would-block datapoint. See [APPROVAL_GATING.md](APPROVAL_GATING.md#separation-of-duties-for-execution-specifications-and-strict-release-promotions-cit-697).

**Escalation.** Record the organisations and users. The security owner decides between adding approvers and staying in `shadow`, and signs off the flip to `strict`.

<a id="citadel-ledger-write-error"></a>

## citadel-ledger-write-error

**Symptom.** The sum of `Citadel/Governance LedgerWriteError` (no dimension) was 1 or more in a 5 minute period. A governance-ledger audit row could not be written. Every `LedgerWriteError` raised by `backend/src/utils/governance-ledger-writer.ts` counts, whether the row was refused (a blank field, an unconfigured `GOVERNANCE_LEDGER_TABLE`) or the write itself failed (throttling, an IAM or KMS error, a cancelled transaction). The metric is also published per `Scope` (the ledger scope, for example `workflow-publish-approval`), so the series by scope names the decision that was affected. Missing data does not breach: a platform with no failed ledger write emits nothing.

What a failure did depends on the scope:

- `workflow-publish-approval`, `org-enforcement-mode`, `org-trusted-accounts`: the change and its ledger row commit in one DynamoDB transaction. The caller got an error and **nothing was committed**: the workflow is still DRAFT, the organisation row is unchanged. The user can retry.
- `registry-approval` (approve or reject of an agent, app or tool record): a `PENDING:` row is written before the registry transition. If that write failed, the transition was **not attempted** and the record is unchanged. If the later completed row failed, the transition **was applied** and the pending row (`details.phase` = `pending`) is the only ledger record of it; the caller saw success.
- `app-delete`, `agent-delete`, `approval-policy-put`, `approval-policy-delete`, `user-role-assignment`, `datastore-delete-trust-refused`: the row is written before the change (the existing audit-first rule), so a failure stopped the change.
- `capability-call` (a capability broker call): the admitted row commits with the call's daily counter before the capability runs. A failure means the call was refused with a 503 and **nothing ran**; a refusal row that failed to write also answers 503. The caller can retry.
- `app-publish-approval`, `workflow-unpublish`, `intake-privileged-mutation`: the row is still written after the change and CIT-698 did not move it. The metric counts the failure and the caller got an error, but the change may already be applied. Check the record.

**First checks.**

1. Find the scope: graph `LedgerWriteError` by `Scope` in namespace `Citadel/Governance`, or search the resolver log groups (Logs Insights over `/aws/lambda/*`) for `Ledger audit row not recorded` and `Ledger audit row and decision not committed`. The message names the scope and the underlying error.
2. Read the underlying error. `GOVERNANCE_LEDGER_TABLE is not configured` is a deployment fault (the function environment lost the variable). `AccessDeniedException` or a KMS error means the function role cannot write the ledger table or use its key. `ProvisionedThroughputExceeded` or `ThrottlingException` is capacity. `TransactionCanceledException` with a reason on the second item is the ledger put failing inside a transaction.
3. For `registry-approval`, find rows that stand alone: in the ledger, a row whose reason starts `PENDING:` with no later row for the same target whose `details.pendingFindingId` is that row's `findingId`. Open the record (agent, app or tool) and read its status. If it moved to the decided status, the completed row is missing; if it did not, the decision was not applied.

**Likely causes.**

- The ledger table is throttled or unavailable.
- A role or key policy change removed `dynamodb:PutItem` on the ledger table or `kms:GenerateDataKey` on its key from a resolver.
- `GOVERNANCE_LEDGER_TABLE` is missing from a function's environment after a deploy.
- A caller sent a decision with no organisation, which the writer refuses.

**Remediation.** Fix the cause (capacity, role, key policy or environment), then ask the user to repeat the change. A change refused for a ledger failure has no ledger row and no effect, so a retry is safe. For a `registry-approval` pending row with no completed row and an applied status, the pending row stands as the audit record; do not write a second row by hand (the ledger is write-once), and note the case in the incident. The alarm returns to OK after the next 5 minute period with no datapoint.

**Escalation.** Record the scope, the error and the time window. If decisions were applied with only a pending row, tell the security owner, who decides whether the audit record needs a supplementary entry. A failing ledger blocks every human decision it guards, so treat a sustained alarm as an outage of approvals and publishing.

<a id="citadel-apps-meta-reconciler"></a>

## citadel-apps-meta-reconciler

**Symptom.** The sum of `Citadel/Reconciler Refused` and `Citadel/Reconciler Errors` (dimension `Environment`) was 1 or more over the 6 hour run period. The scheduled apps-meta reconciler (`ReconcileAppsMetaScheduledFunction`, every 6 hours) returns success even when it refused records or counted errors, so the Lambda error alarms do not fire. `Refused` counts app records whose server-stamped `orgId` or `createdBy` is absent, or whose manifest `orgId` or `createdBy` disagrees with the server-stamped value. Each refused record is not mirrored into the AppsTable `#META` mirror, so it does not appear in `listApps`. `Errors` counts failed registry listings, `#META` reads or writes and scans, and a run that threw publishes `Errors` = 1. Missing data does not breach: a run that never started publishes nothing, and its failed event lands in `citadel-backend-async-dlq` (see [citadel-dlq-not-empty](#citadel-dlq-not-empty)).

**First checks.**

1. Open the log group of `ReconcileAppsMetaScheduledFunction` and read the last `summary:` line. It carries `refused`, `errors`, `orphan`, `skippedNonApp` and `inSync` for the run.
2. Find the refused records: filter the log group for `REFUSED`. Each line holds the app id and a reason code, never an org or user value. `server-fields-missing` means the record has no top-level `orgId` or `createdBy`. `manifest-mismatch` means the manifest disagrees with them.
3. Find the errors: filter for `ERROR`. The lines name the step that failed (`Failed to list Registry agent records`, `GetItem failed`, `AppsTable scan failed`, `projection failed`).
4. Compare with the `Orphan` series. The `#META` row of a refused record is not an orphan: it is logged as `drift=refused` and counted as `refusedMeta` in the summary line, and it stays in place until the record is fixed. `Orphan` counts rows with no Registry app record.

**Likely causes.**

- `server-fields-missing`: an app created before `createApp` and intake stamped the identity fields. The owner-run `backend/scripts/backfill-app-record-identity.ts` stamps these (dry-run first), including apps with one of the two fields already present.
- `manifest-mismatch`: a forged or corrupted record. Treat it as a possible tenant-isolation event, do not stamp it, and escalate.
- `Errors`: throttled or denied DynamoDB or registry calls, or a registry outage.

**Remediation.** For `server-fields-missing`, run the backfill script's dry-run, review the planned set and its refusals, then apply it (see `backend/scripts/README.md`, section backfill-app-record-identity). An APPROVED app needs `--restore-approval` (the write resets approval and the script restores it); the dry-run plan shows `restoreApproval=submit+decide`. An organisation that differs only in letter case is handled with `--organizations-table`. Apps the backfill still refuses (an organisation conflict of more than letter case, or a status other than DRAFT or APPROVED) need an owner decision or another route. For `Errors`, fix the cause and wait for the next run, or invoke the function once and read the new `summary:` line. The metric is published per run, so the alarm returns to OK after the next 6 hour period whose run has `refused` and `errors` at 0.

**Escalation.** Record the refused app ids and reason codes. The platform on-call engineer owns the backfill and error causes. A `manifest-mismatch` goes to the security owner before any record is changed.

<a id="citadel-slo-subsystem-alarms"></a>

## citadel-slo-\<subsystem\> (composite roll-ups)

**Symptom.** One of the composite alarms `citadel-slo-workflow`, `citadel-slo-api`, `citadel-slo-cost` or `citadel-slo-governance` is in ALARM. A composite is in ALARM while any of its member alarms is, so it is a roll-up of state, not a separate signal. It has no notification action: each member already notifies the `citadel-alarms` topic, so a person is told about the member, not about the composite. The composites are on the `citadel-platform-health` dashboard under "SLO roll-up per subsystem".

**First checks.**

1. Open the composite in the CloudWatch console. Its alarm rule lists the members; the ones in ALARM are the cause.
2. Go to the runbook section of each member in ALARM:
   - `citadel-slo-workflow`: [citadel-workflow-node-failure](#citadel-workflow-node-failure), [citadel-workflow-queue-wait](#citadel-workflow-queue-wait), [citadel-dlq-not-empty](#citadel-dlq-not-empty), [citadel-dlq-not-empty-shared](#citadel-dlq-not-empty-shared).
   - `citadel-slo-api`: [citadel-appsync-5xx](#citadel-appsync-5xx), [citadel-apps-meta-reconciler](#citadel-apps-meta-reconciler), [citadel-provisioner-role-sweeper](#citadel-provisioner-role-sweeper), [citadel-deploy-smoke-failed](#citadel-deploy-smoke-failed).
   - `citadel-slo-cost`: [citadel-cost-reconciler-stalled](#citadel-cost-reconciler-stalled), [citadel-cost-drift-high](#citadel-cost-drift-high), [citadel-model-prices-stale](#citadel-model-prices-stale).
   - `citadel-slo-governance`: [citadel-eval-drift](#citadel-eval-drift), [citadel-role-gate-mode-unresolved](#citadel-role-gate-mode-unresolved), [citadel-live-membership-mode-unresolved](#citadel-live-membership-mode-unresolved), [citadel-platform-admin-cross-org-write](#citadel-platform-admin-cross-org-write), [citadel-release-dispatch-would-block](#citadel-release-dispatch-would-block), [citadel-separation-of-duties-would-block](#citadel-separation-of-duties-would-block), [citadel-ledger-write-error](#citadel-ledger-write-error).

**Likely causes.** See the member sections. A composite returns to OK when its last member does.

**Remediation.** Fix the member alarms. Do not edit or silence a composite to clear it. The membership is defined in `backend/lib/slo-subsystems.ts`; a new telemetry alarm must be added there, and `backend/test/telemetry-slo-composite-alarms.test.ts` fails until it is.

**Escalation.** As for the member alarm. Paging only on the composite would need a second SNS topic that separates paging from ticketing; that is not set up (see [adr/0001-per-environment-alarm-thresholds.md](adr/0001-per-environment-alarm-thresholds.md)).

<a id="role-gate-strict-flip"></a>

## Role gate: flip to strict, roll back and metrics

This is a procedure, not an alarm. It covers the SSM parameter `/citadel/authz/role-gate/<ENVIRONMENT>` that stages enforcement of the project, workflow, tool-config, execution, intake message, consent record and data store write gate (`backend/src/utils/write-gate.ts`; model in [GOVERNANCE_POLICY_MODEL.md section 5.4](GOVERNANCE_POLICY_MODEL.md#54-role-gate-mode-write-authorization)). Values are `permissive`, `shadow` and `strict`. Only `strict` refuses a write; the other two log and count the denial and let the write proceed.

**What a deploy does.** CDK seeds the parameter only when it is absent and never overwrites an existing value. A new environment starts in `strict` when its name starts with `prod` and in `shadow` otherwise. A new production environment therefore enforces from its first deploy, and the seeded admin needs a membership before it can write ([TENANCY.md](TENANCY.md)). Changing the mode is an operator action with `aws ssm put-parameter`, recorded in the parameter history and CloudTrail. No code change or redeploy is needed.

**Before the flip.**

1. Read the current value: `aws ssm get-parameter --name /citadel/authz/role-gate/dev --query Parameter.Value --output text`.
2. Check the would-block evidence over a window with real write traffic. In CloudWatch namespace `Citadel/Authz`, query `RoleGateDenied` for each `Kind` and `Field`. A denial counted on the plain `Kind, Field` series is one that strict will refuse. Cross-check with a Logs Insights filter on `role_gate_denied` in the workflow, execution, tool-config, project and document-upload resolver log groups.
3. Confirm `RoleGateModeUnresolved` is 0. A non-zero count means a gate could not read the parameter and is already acting as `strict` (see the metric section below).
4. Treat zero denials as evidence only if the window contained gated writes. A quiet environment proves nothing.
5. The same parameter stages the confinement of platform-admin writes (CIT-657 PR 4 and PR 5, [TENANCY.md](TENANCY.md)). Query `PlatformAdminWriteWouldBlock` (namespace `Citadel/Authz`, dimension `Site`) over the same window: each datapoint is a platform admin write on another organisation's row or Project that `strict` will refuse, and `Site` names the resolver. Under `strict`, an admin without a `UserOrgMembership` row cannot write any organisation's rows, so count the admins that have one first (the command is in [TENANCY.md](TENANCY.md)). A refusal logs `platform_admin_write_refused` and reaches the caller as `Access denied`. Platform-admin reads of another organisation's chatter stream or trace (CIT-657 PR 7) and of its project content (conversations, documents, report links, transcripts, ADRs, specifications, event streams: PR 8) are staged by the same parameter: query `PlatformAdminContentReadWouldBlock` (same namespace and dimension) the same way, and know that under `strict` a refusal logs `platform_admin_content_read_refused` and the caller gets a 403 (trace), a refused subscribe (chatter) or `Access denied` (project content). An admin with no membership row reads no organisation's chatter, trace or project content.

**Flip to strict.**

```bash
aws ssm put-parameter \
  --name /citadel/authz/role-gate/dev \
  --type String --value strict --overwrite
```

A warm Lambda container re-reads the parameter after its 300 second cache expires, and a cold container reads it at once, so allow up to 5 minutes. Confirm with `aws ssm get-parameter` and by checking that new `role_gate_denied` log lines carry `"mode":"strict"` and that refused writes return `UnauthorizedError` or `Access denied`.

**Roll back.** Write the previous value with the same command and `--value shadow` (or `permissive`). It takes effect within 5 minutes. Rolling back by parameter needs SSM to be readable; while it is not, every gate reads `strict` (see below).

**Live role (CIT-551).** The gate can judge the caller's live role, read from the membership row, instead of the token's group claim ([GOVERNANCE_POLICY_MODEL.md section 5.5](GOVERNANCE_POLICY_MODEL.md#55-live-role-for-the-role-gate-membership-row)). It is staged by a second parameter, `/citadel/authz/live-membership/<ENVIRONMENT>`. Before moving it to `strict`: run `npm run backfill:membership-roles` until it exits 0 ([runbook](runbooks/membership-role-backfill.md)), then check that `Citadel/Authz LiveRoleDivergence` (dimensions `Kind`, `Field`) is 0 over a window with gated writes, with the parameter in `shadow`. A non-zero count is a caller whose claim role and live role differ, or whose row has no role; the `live_role_divergence` log line carries the `reason`. Under `strict` a caller without a membership row or a role is refused, and so is every caller while the row cannot be read. Roll back with `--value shadow` on the live-membership parameter.

**Who may run org-level workflows under strict.** `startExecution`, `cancelExecution` and `resumeExecution` on an org-level workflow (no `appId`) need `registry:update`, which only `architect` and `admin` hold. A `developer` or `project_manager` who runs, cancels or resumes one is refused with `UnauthorizedError` once the mode is `strict`; there is no exception. Before the flip, check the `RoleGateDenied` series with `Field` set to those three fields to see who would be refused, and move those users to a role that holds the permission or run the workflow on their behalf. App-bound executions follow the app editor rule instead.

**RoleGateModeUnresolved.** An unreadable parameter fails closed. A read error (`Reason=ssm_error`, including `ParameterNotFound` and `AccessDeniedException`), a missing or out-of-allowlist value (`Reason=invalid_value`) or an unset `ROLE_GATE_PARAMETER` (`Reason=not_configured`) makes the gate act as `strict` and emits `Citadel/Authz RoleGateModeUnresolved` with that reason plus one `role_gate_mode_unresolved` log line. The result is cached for 30 seconds before the next read, so a sustained fault produces about two points per minute per container, not one per call. Writes from roles without the permission are refused while it lasts. To fix: restore the parameter (`put-parameter` with the intended value), or restore the Lambda role's `ssm:GetParameter` grant, or set `ROLE_GATE_PARAMETER`; the metric stops within one retry window. The [citadel-role-gate-mode-unresolved](#citadel-role-gate-mode-unresolved) alarm pages when the sum of the three reasons reaches 1 in a 5 minute period; still confirm the metric is 0 before every flip.

**Existing environments, first deploy of the seed-if-absent change.** Earlier templates managed the parameter as a CloudFormation `AWS::SSM::Parameter`. Removing that resource makes CloudFormation delete the parameter in the update's cleanup phase, after the seed step has found it present and skipped. Record the value before deploying (`aws ssm get-parameter ...`), and right after the deploy confirm the parameter exists (`deploy.sh` does this read-only check after an all or backend-only deploy and prints a warning with the `put-parameter` command when the parameter is absent; it never writes it); if it does not, recreate it with the recorded value (`aws ssm put-parameter --name ... --type String --value <recorded>`). Until then the gate reads `strict`, and warm containers keep their cached value for up to 5 minutes. New environments are not affected.

**Stack deletion.** The seed has no delete call, so deleting the backend stack leaves the parameter in place. Delete it by hand if the environment is being retired.

<a id="mode-parameters-after-deploy"></a>

## Mode parameters after a deploy

This is a procedure, not an alarm. Four SSM parameters hold an enforcement mode that an operator flips: `/citadel/authz/role-gate/<ENVIRONMENT>` (see [Role gate](#role-gate-strict-flip)), `/citadel/authz/live-membership/<ENVIRONMENT>`, `/citadel/governance/enforce/<ENVIRONMENT>` and `/citadel/governance/effective_at/<ENVIRONMENT>`. The governance pair is written by the `setGovernanceMode` mutation; the others by `aws ssm put-parameter --overwrite`.

**What a deploy does.** Each one is a create-only seed (`backend/lib/create-only-ssm-seed.ts`): a custom resource that calls `ssm:PutParameter` with `Overwrite=false` and tolerates `ParameterAlreadyExists`. It defines no update or delete call, so a redeploy, a change to the seed value, or removing the seed from the template never writes or deletes the parameter. An operator's `strict` survives every deploy. The seed value only matters for a new environment (`strict` in a production environment and `shadow` otherwise for role-gate, `shadow` for live-membership; for `enforce`, `permissive` in dev and test and `shadow` in a production-like environment; `__EMPTY__` for `effective_at`; see [GOVERNANCE_ROLLOUT_RUNBOOK.md](GOVERNANCE_ROLLOUT_RUNBOOK.md#go-live-checklist-for-a-production-like-environment)). Earlier templates managed these as CloudFormation `AWS::SSM::Parameter` resources, and a deploy rewrote them with the template value because the `GitSha` tag changes on every commit.

**First deploy after the change (existing environments).** The seed finds the parameter and skips. CloudFormation then deletes the old managed parameter in the update's cleanup phase, because the resource left the template. The three parameters are therefore absent after that one deploy, and the role gate parameter was the same when it moved. What a missing parameter does until it is restored:

| Parameter                                | Reads as when missing                                                                                                                                                                                                                                                                            |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `/citadel/governance/enforce/<env>`      | `strict` (fail closed): the governance gates can refuse dispatches. `GovernanceModeUnresolved` fires.                                                                                                                                                                                            |
| `/citadel/governance/effective_at/<env>` | no cutoff. Under `permissive` every project counts as grandfathered, so the newer gates apply to none. Under `shadow` or `strict` nothing is grandfathered and `GovernanceModeUnresolved` fires with `Reason=cutoff_missing` ([citadel-governance-mode-unresolved](#governance-cutoff-missing)). |
| `/citadel/authz/live-membership/<env>`   | `shadow` (logged, not enforced): a `strict` flip stops applying. `LiveMembershipModeUnresolved` fires and pages [citadel-live-membership-mode-unresolved](#citadel-live-membership-mode-unresolved).                                                                                             |

**Steps.**

1. Before the deploy, `deploy.sh` records the four mode parameters for you: it writes them to `deployment-mode-parameters.json` and prints a `put-parameter` command with the real value for each (see [Mode parameter snapshot](DEPLOYMENT.md#7-mode-parameter-snapshot)). If a parameter cannot be read and the diff deletes it, the deploy refuses. Without `deploy.sh`, or as a manual fallback, record the three values yourself:

   ```bash
   for p in governance/enforce governance/effective_at authz/live-membership; do
     aws ssm get-parameter --name /citadel/$p/<ENVIRONMENT> --query Parameter.Value --output text
   done
   ```

2. Deploy. After an `all` or `backend` deploy, `deploy.sh` reads each parameter (read-only) and prints a warning with the `put-parameter` command for any that is missing, using the recorded value when the snapshot holds one. It never writes one. The deploy pipeline needs `allow_deletions` for this migration, because the diff shows the old parameters as deletions.
3. For each missing parameter, write back the recorded value, for example `aws ssm put-parameter --name /citadel/governance/enforce/<ENVIRONMENT> --type String --value <recorded> --region <region>`. `enforce` accepts only `permissive`, `shadow` or `strict`. `effective_at` takes the recorded ISO-8601 timestamp, or `__EMPTY__` if it was empty. Warm containers re-read within 5 minutes (governance flag: 60 seconds).
4. If `effective_at` was recorded as a timestamp and the mode is `shadow` or `strict`, confirm the timestamp is back before the first dispatch: without it nothing is grandfathered under `shadow` or `strict` (`cutoff_missing`), and every project is under `permissive`.

**Later deploys.** No action. The `deploy.sh` check stays quiet while all parameters exist.

**Release gate parameter (CIT-734).** `/citadel/governance/release-gate/<ENVIRONMENT>` is a fifth operator-flipped mode, a create-only seed in the governance stack (`ReleaseGateModeSeed`, `backend/lib/release-gate-mode.ts`). It is new, so no CloudFormation-managed copy is deleted and there is nothing to restore after the first deploy. It seeds `strict` when the environment name starts with `prod` and `shadow` otherwise. It governs the release gate only; every other gate keeps `/citadel/governance/enforce/<ENVIRONMENT>`. A missing or invalid value reads `strict` (fail closed) and counts in `GovernanceModeUnresolved`. Flip and roll back with `aws ssm put-parameter --overwrite`: see [citadel-release-dispatch-would-block](#citadel-release-dispatch-would-block) and [RELEASE_RUNBOOK.md](RELEASE_RUNBOOK.md#6-enforcement-modes-per-environment).

**Authority gate parameter (CIT-817).** `/citadel/governance/dispatch-authority/<ENVIRONMENT>` is an operator-flipped mode, a create-only seed in the governance stack (`DispatchAuthorityModeSeed`, `backend/lib/dispatch-authority-mode.ts`). It is new, so no CloudFormation-managed copy is deleted and there is nothing to restore after the first deploy. It seeds `strict` when the environment name starts with `prod` and `shadow` otherwise. It governs only the step runner's evaluation of the authority graph for a workflow node's agent; every other gate keeps `/citadel/governance/enforce/<ENVIRONMENT>`. A missing or invalid value reads `strict` (fail closed) and counts in `GovernanceModeUnresolved`. Flip and roll back with `aws ssm put-parameter --overwrite`: see [GOVERNANCE_ROLLOUT_RUNBOOK.md](GOVERNANCE_ROLLOUT_RUNBOOK.md#the-authority-gate-parameter-cit-817).

**Separation-of-duties parameter (CIT-697).** `/citadel/governance/separation-of-duties/<ENVIRONMENT>` is a sixth operator-flipped mode, a create-only seed in the governance stack (`SeparationOfDutiesModeSeed`, `backend/lib/separation-of-duties-mode.ts`). It is new, so no CloudFormation-managed copy is deleted and there is nothing to restore after the first deploy. It seeds `strict` when the environment name starts with `prod` and `shadow` otherwise. It governs only the rule that the requester of an execution specification, and the author of a release promoted under strict governance, may not approve it. A missing or invalid value reads `strict` (fail closed) and counts in `SeparationOfDutiesModeUnresolved`. Flip and roll back with `aws ssm put-parameter --overwrite`: see [citadel-separation-of-duties-would-block](#citadel-separation-of-duties-would-block).

**Stack deletion.** The seeds have no delete call, so deleting the backend or governance stack leaves the parameters in place. Delete them by hand if the environment is being retired.

<a id="s3-datastore-bucket-tag-scan"></a>

## S3 datastore bucket tag scan

This is a detective procedure, not an alarm. Before CIT-624, an S3 `CREATE_NEW` datastore whose bucket name was a mixed-case spelling of an existing `citadel-*` bucket passed the ownership preflight, and on us-east-1 `CreateBucket` then answered 200 for the bucket the account already owned. The adapter overwrote that bucket's tags with the caller's `citadel:dataStoreId` and `citadel:orgId`, and the datastore role got access to it. The adapter now normalises the name once, reads `GetBucketTagging` after `CreateBucket` and refuses any existing TagSet that does not name this datastore and organisation (`backend/src/lambda/adapters/s3-adapter.ts`). Buckets hijacked before that fix are still tagged wrongly, so run the scan once per environment and region, us-east-1 first.

```bash
cd backend
npm run datastores:scan-s3-tags -- --env <env> --region <region>
```

The scan is read-only (`s3:ListAllMyBuckets`, `s3:GetBucketTagging`, `dynamodb:Scan`); it has no `--apply`. It prints one `[FINDING] <reason> bucket=<name> dataStoreId=<id>` line per finding and a count per reason, and never prints organisation or tag values. Exit code 1 means a finding or a read error.

| Finding                                                            | Meaning                                                                                                                        | Action                                                                                                                                                                                                      |
| ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `platform-bucket-tagged`                                           | A platform bucket (CDK tags `Project=Citadel`, `ManagedBy=cdk`) carries `citadel:dataStoreId`. This is the takeover signature. | Treat as an incident. Read the bucket's tags and CloudTrail `PutBucketTagging` events, restore the platform tags, delete the datastore row and its `citadel-ds-<id>` role, and review the bucket's objects. |
| `tag-unknown-datastore`, `tag-org-mismatch`, `tag-bucket-mismatch` | The bucket's datastore tag names no row, a row of another organisation, or a row that records a different bucket.              | Find the writer of the tags in CloudTrail. Do not retag until you know which datastore owns the bucket.                                                                                                     |
| `row-tag-points-elsewhere`, `row-bucket-untagged`                  | A datastore row whose bucket is tagged for someone else, or not tagged.                                                        | The row's role may reach a bucket it does not own. Disconnect the datastore, then re-provision.                                                                                                             |
| `row-bucket-missing`                                               | The row names a `citadel-*` bucket that is not in this region.                                                                 | Usually a deleted bucket or a row in another region; confirm and clean up the row.                                                                                                                          |
| `tags-unreadable`                                                  | `GetBucketTagging` failed for a reason other than "no tags".                                                                   | Fix the permission or region and run the scan again.                                                                                                                                                        |

Escalation: any `platform-bucket-tagged` finding goes to the security owner at once.

<a id="worker-state-ttl-backfill"></a>

## Worker-state ttl backfill

This is a one-time procedure, not an alarm. The supervisor watchdog scans `citadel-worker-state-<env>` every 5 minutes. The Scan is kept because the table is TTL-bounded ([ADR 0004](adr/0004-watchdog-tracking-table-scan.md)), but a tracking row written before PR #822 has no `ttl`, never expires and is read by every scan. `backend/scripts/backfill-worker-state-ttl.ts` gives each such row `ttl = now + 7 days`, the lifetime the supervisor gives a new row (`TRACKING_ROW_TTL_SECONDS` in `arbiter/supervisor/index.py`; a unit test keeps the two equal).

**When.** Once per environment, by the owner, after the release that holds the script. Running it again is safe and finds nothing once every row has a `ttl`.

**How.** From `backend/`, with credentials for the target account, dry run first:

```bash
npm run backfill:worker-state-ttl -- --environment <env> --region <region>
# read the summary, then:
npm run backfill:worker-state-ttl -- --environment <env> --region <region> --apply
```

The script refuses to run without `--environment` and without a region (`--region`, `AWS_REGION` or `AWS_DEFAULT_REGION`). The table is `citadel-worker-state-<env>`. The dry run reads only `requestId` and `ttl` and writes nothing.

**Expected output.** A JSON summary and up to five sample request ids; no other row attribute is read or printed.

| Field      | Meaning                                                                                                                                                                                  |
| ---------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `scanned`  | Rows read.                                                                                                                                                                               |
| `eligible` | Rows with no `ttl` attribute. After `--apply`, this is what the run tried to update.                                                                                                     |
| `updated`  | Rows given a `ttl` (`--apply` only).                                                                                                                                                     |
| `skipped`  | Eligible rows that another writer stamped, or deleted, before the update. The write is conditional on the row existing and having no `ttl`, so the writer wins and nothing is recreated. |
| `failed`   | Updates that errored, or rows without a `requestId`.                                                                                                                                     |

Exit codes: 0 nothing left to do; 1 a failure (re-run, and read the `ERROR` lines); 3 a dry run found rows that `--apply` would update. After a successful `--apply`, a second dry run reports `eligible` 0 and exits 0.

**What it does not do.** It never changes a row that has a `ttl`, and it does not skip open rows: a legacy open row has no `createdAt`, so the watchdog could never fail it, and a new row gets the same 7 days whether it is open, complete or parked. DynamoDB deletes a row some time after its `ttl` passes, so a row is not removed at the moment the ttl is set or reached.

**Escalation.** A non-zero `failed` after a re-run goes to the platform on-call engineer. Record the environment, the counts and the first error line.

<a id="binding-unbound-agent-code"></a>

## Binding unbound agent code

This is a one-time procedure per organisation, not an alarm. A tenant agent record made before code binding (CIT-625) does not carry both a `codeKey` and a `codeSha256` (one of them alone, or an empty value, counts as unbound). Its code sits in a file directly under `agents/` of the code bucket, a location that records of every organisation could read. CIT-750 makes such a record fail closed: the worker refuses it and the editor shows a placeholder. `backend/scripts/bind-flat-agent-code.ts` gives each such record its own copy at `agents/<recordId>/<basename>` and stamps that key and the copy's SHA-256 on the registry record ([AGENT_RECORDS.md, Agent Code Binding](AGENT_RECORDS.md#agent-code-binding)).

**When.** In each environment that holds unbound tenant agents, once per organisation, by the platform owner, as soon as CIT-750 is deployed there or about to be: until a record is bound it fails closed. Never in a production environment: the script refuses an `--environment` that starts with `prod`. It also refuses a missing `--org` and the all-organisations sentinel.

**Credentials.** The operator's principal needs `s3:GetObject` on the flat keys and `s3:PutObject` on `agents/<recordId>/*` in the code bucket (plus the KMS rights of the bucket's key, if it has one), registry get and update on the record, and `dynamodb:Scan` on `citadel-agents-<env>`. It needs no delete right and the script never deletes.

**Dry run.** From `backend/`:

```bash
npm run agents:bind-flat-code -- --environment <env> --org <orgId> --region <region> \
  --registry-id <registryId> --bucket <code bucket> --ledger <file>
```

The dry run reads the table, the flat objects and the registry records and writes nothing to AWS. The console shows a JSON summary with counts only; the ledger file lists each record with the digest it would stamp. `--registry-id` and `--bucket` can come from `REGISTRY_ID` and `AGENT_BUCKET_NAME`. The ledger is a local JSON file (mode 0600); each run appends a run object. If the table scan fails (for example, access denied), the console shows only that the scan failed; the cause is in the `fatal` field of that run in the ledger, so pass `--ledger` on a dry run too when you need it.

| Count          | Meaning                                                                                                                                                                             |
| -------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `scanned`      | Rows of the organisation read.                                                                                                                                                      |
| `excluded`     | Rows left out: seeded rows, pointer rows and their targets, rows that already carry both a key and a digest.                                                                        |
| `candidates`   | Unbound canonical rows.                                                                                                                                                             |
| `wouldBind`    | Records `--apply` would bind (dry run).                                                                                                                                             |
| `bound`        | Records bound (`--apply`).                                                                                                                                                          |
| `notBindable`  | The row has no file name, or no object exists under `agents/<basename>`. There is no code to bind; the record is left alone.                                                        |
| `skipped`      | See the `reason` in the ledger: the registry already holds the record bound, its status is not DRAFT, APPROVED or PENDING_APPROVAL, the target holds other bytes, or a read failed. |
| `failed`       | A write step failed. The run stopped there.                                                                                                                                         |
| `notAttempted` | Candidates after a failure.                                                                                                                                                         |

Exit codes: 0 nothing left to do; 1 a failure, a read failure or a target that holds other bytes (read the ledger); 3 a dry run found records that `--apply` would bind.

**Apply.** Add `--apply` (the ledger is then required):

```bash
npm run agents:bind-flat-code -- --environment <env> --org <orgId> --region <region> \
  --registry-id <registryId> --bucket <code bucket> --ledger <file> --apply
```

For each record, in this order: (i) an APPROVED or PENDING_APPROVAL record goes back to DRAFT through the function the editor's save uses, and the record is left alone if the registry still reports it approved; (ii) `agents/<basename>` is copied to `agents/<recordId>/<basename>` (a target with the same bytes needs no copy; a target with other bytes makes the script skip the record before step (i)); (iii) the SHA-256 of the copied object is stamped with the key on the registry record through the function the editor's save uses; (iv) the record is read back: DRAFT, with the key and digest as written. The script never deletes or changes a flat object and never writes the agents table; registry-sync mirrors the stamped record into the row. A record whose registry status is REJECTED or DEPRECATED is skipped.

**If a run stops.** The first write failure stops the run and the ledger shows how far that record got (`steps`). Fix the cause and run the same command again: a record the registry already holds bound is skipped, and a DRAFT record with a copy and no stamp is finished. A dry run after a successful apply reports `wouldBind` 0.

**What owners and approvers do afterwards.**

1. The owner of each demoted agent resubmits it for approval. The registry approves it at once when auto-approval is on; otherwise it waits in PENDING_APPROVAL.
2. An approver reads the code in the editor before approving. The flat location was shared, so the bytes were never reviewed as belonging to this record; the digest now pins them, and approval is the first time anyone reviews them as such.
3. When every bound record is back in service and CIT-750 is deployed, the flat files under `agents/` that no record needs can be deleted by the owner. The script does not delete them. Seeded agents keep their flat files.

**What it cannot do.** A record whose file is gone, or whose row has no file name, has no code to bind. The ledger lists it as `not-bindable`; the owner re-creates the agent or pastes its code in the editor ([Binding an agent by hand](#binding-an-agent-by-hand)).

**Escalation.** A `failed` count that stays above 0 after a second run, or a ledger record with `target-exists-with-other-bytes`, goes to the platform on-call engineer. Record the environment, the counts and the ledger reason.

<a id="binding-an-agent-by-hand"></a>

## Binding an agent by hand

This is a procedure per agent, not an alarm. It is for an agent whose record names no code (no `codeKey` and `codeSha256`) and which [Binding unbound agent code](#binding-unbound-agent-code) could not bind: no file directly under `agents/`, or no file name (CIT-873, decision D35). Why this path and not a script: [AGENT_RECORDS.md, Binding an agent by hand](AGENT_RECORDS.md#binding-an-agent-by-hand-cit-873).

**Who.** An architect or admin of the record's organisation saves the code (for another user's `DRAFT`, only its creator or an admin). An admin approves. Your own credentials need `dynamodb:Scan` on `citadel-agents-<env>` (step 1) and `s3:GetObject` and `s3:ListBucket` on the code bucket (steps 2 and 3); no stack role is involved.

**1. Find the agents.** The refusal `N agents of this workflow cannot run, so it was not started: <name> (needs code)` names the agents of one workflow. To list every unbound agent, scan the agents table (read-only; the seeded `fabricator` agent has no module and carries neither field, so it can appear in the result; it needs no code):

```bash
aws dynamodb scan --table-name citadel-agents-<env> --region <region> \
  --filter-expression 'attribute_not_exists(#c) AND (attribute_not_exists(#k) OR #k = :e OR attribute_not_exists(#s) OR #s = :e)' \
  --expression-attribute-names '{"#c":"_canonicalRecordId","#k":"codeKey","#s":"codeSha256","#n":"name","#o":"orgId","#r":"registryStatus"}' \
  --expression-attribute-values '{":e":{"S":""}}' \
  --projection-expression 'agentId, #n, #o, #r' --output table
```

**2. Look for an older file.** List the name-keyed prefix of the agent's exact name (names that differ by a hyphen or an underscore are different agents):

```bash
aws s3api list-objects-v2 --bucket <code bucket> --prefix 'agents/<agent name>/' \
  --query 'Contents[].[Key,Size,LastModified]' --output table
```

No object: go to "No stored file" below. The worker, `getAgentCode` and `bind-flat-agent-code.ts` never read this prefix (CIT-750), so a file found here binds nothing until you do step 3 to 5.

**3. Read and review the file.** `aws s3 cp s3://<code bucket>/agents/<agent name>/<file> <local file>`. Read it as this agent's code: the prefix is built from a name and nothing in the key ties the file to this record, so your review is the only check that it belongs to it. Do not copy the object to `agents/<recordId>/` yourself.

**4. Save it in the Code tab.** Open the Agent Catalog (`/agent-catalog`), open the agent, choose the Code tab, Edit, paste the code, Save. For an `APPROVED` agent a dialog says "Saving will require re-approval"; choose Save. The save binds the code, runs the code validator (its findings are advice) and returns the record to `DRAFT`.

**5. Submit and approve.** On the `DRAFT` agent (its card or its details page) choose Activate; the record becomes `PENDING_APPROVAL`, or `APPROVED` at once when the registry auto-approves. An approver opens `/approvals` (Pending Approvals), reads the "Code check" column and the code, and approves.

**6. Check.** Start the workflow again; the refusal no longer names the agent. Once `registry-sync` has mirrored the stamp into the row, the scan of step 1 no longer lists it.

**No stored file.** There is no code to load. Write the agent's code in the Code tab and continue with step 4, or re-create the agent.

<a id="recording-code-validator-results"></a>

## Recording code validator results

This is a one-time procedure per environment, not an alarm. A Code-tab save records the code validator's result on the agent record (CIT-833, [AGENT_RECORDS.md, Code validator findings](AGENT_RECORDS.md#code-validator-findings-cit-833)). A record whose code was saved before that change, or written by the fabricator, the seeder or an owner script, has no result and shows "code not checked" on the Approvals page. `backend/scripts/backfill-code-validation.ts` runs the validator on the stored code of those records and records the result.

**What it writes.** Only `codeValidation` in the record's custom metadata, only on DRAFT records, merged onto the metadata the record holds when it is re-read just before the write. It does not change code, digest, status or any other field. An APPROVED or PENDING_APPROVAL record is never written, because the registry returns a record to DRAFT on any metadata edit; the script counts those as `notDraft`. They get a result at their next save. Filling them anyway would withdraw their approval or submission, which is the owner's decision.

**Credentials.** Registry get, list and update; `s3:GetObject` on `agents/<recordId>/*` of the code bucket; `lambda:InvokeFunction` on `citadel-code-validator-<env>`. Never production credentials (the script refuses a name that starts with `prod`).

**Dry run.** From `backend/` (reads the registry and writes nothing; it does not call the validator):

```bash
npm run agents:backfill-code-validation -- --environment <env> --region <region> \
  --registry-id <registryId> --bucket <code bucket>
```

The summary counts `candidates` (bound agent records with no result for their current digest), `wouldFill` (DRAFT records `--apply` would fill) and `notDraft`. Exit codes: 0 nothing to fill; 1 an incomplete registry read, a failed write or a validator that could not be reached; 3 a dry run found records that `--apply` would fill.

**Apply.** Add `--apply --ledger <file>`. Per record: read the object at the record's own `codeKey`; skip the record if its SHA-256 is not `codeSha256`; validate those bytes; write the result with that digest. A validator that cannot be reached stops the run without a write. The ledger (mode 0600) lists record id, status, digest and outcome, and no code text. A re-run starts from the current state.

**Escalation.** A run that stops on an unreachable validator: check that `citadel-code-validator-<env>` exists (ArbiterStack) and that the operator may invoke it, then run again.

<a id="platform-check"></a>

## Platform check (deploy verification under the strict live-membership mode)

This is a read-only check, not an alarm. Under `/citadel/authz/live-membership/<env>` = `strict`, a caller that has no membership row is refused by every resolver that runs the live check, so an operator host with no Cognito user cannot send the agent list query or the query behind an agent's Code tab (CIT-815). The platform check function answers the same two questions server-side, with its own identity, and returns counts and states only. It cannot write, approve or register anything: write steps stay with a signed-in admin.

**Who can call it.** Only an IAM principal that holds `lambda:InvokeFunction` on it. It has no AppSync data source, no function URL, no resource policy and no trigger, and a synth guard (`backend/test/registry-stack-platform-check.guard.test.ts`) fails when any of them appears. The operator's identity policy needs `lambda:InvokeFunction` on the function and `cloudformation:DescribeStacks` to read its name.

**What it can read.** Its role holds `dynamodb:Scan` on the agents table, `s3:GetObject` on `agents/*/*` of the code bucket (record-scoped keys only, the same scope as the agent code resolver) and `s3:ListBucket` on that bucket, which turns a missing key into a 404. Nothing else. It reads the agents table's cache rows, not the registry, so a row that lags its registry record shows the cache state (the lag report is a separate check).

**Invoke.** The function's name is the output `PlatformCheckFunctionName` of `citadel-registry-<env>`:

```bash
FN=$(aws cloudformation describe-stacks --stack-name citadel-registry-<env> \
  --query "Stacks[0].Outputs[?OutputKey=='PlatformCheckFunctionName'].OutputValue" --output text)
aws lambda invoke --function-name "$FN" --cli-binary-format raw-in-base64-out \
  --cli-read-timeout 330 --payload '{"check":"all"}' out.json && cat out.json
```

`check` is `list-agents`, `code-binding` or `all` (the default). Any other value answers `{"overall":"ERROR","reason":"unknown_check"}` and reads nothing.

**The answer.** `{version, environment, generatedAt, overall, checks}`. Every string in it is `PASS`, `FAIL`, `ERROR`, a fixed reason code, the environment name or a time; no agent id, name, organisation, code or error text can appear (a handler test feeds hostile row values and asserts it). `overall` is `ERROR` when any check is, else `FAIL` when any check is, else `PASS`.

| Check          | Fields                                                                                                                                                                                                                                                                         | `FAIL` when                                                                                                                 |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------- |
| `list-agents`  | `rows`; `rowsWithoutAgentId`; `stored` (counts of stored state: `active`, `inactive`, `maintenance`, `absent`, `pending`, `unmapped`); `notRunnable` (= `unmapped`, served `inactive`)                                                                                         | `rowsWithoutAgentId` is above 0: the list drops such a row                                                                  |
| `code-binding` | `totals`, `byClass` (`system`, `tenant`, `unknown` organisation) with `rows`, `unbound`, `boundOk`, `objectMissing`, `keyMismatch`, `digestMismatch`, `invalidKey`, `readError`, `notChecked`; `byStatus` (`rows`, `bound`, `unbound` per registry status, `none` and `other`) | `keyMismatch`, `digestMismatch`, `invalidKey` or `readError` is above 0: `getAgentCode` would raise an error for such a row |

The `code-binding` steps follow `getAgentCode` (`backend/src/lambda/agent-code-resolver.ts`): derive the record-scoped key, read the binding, compare the key, read the object, compare its SHA-256. An `unbound` row and an `objectMissing` row are counted and do not fail the check, because `getAgentCode` answers the placeholder code for them. `notChecked` counts bound rows past the read cap (`PLATFORM_CHECK_MAX_OBJECTS`, default 2000); with any, the check is `ERROR` (`object_cap_reached`) unless a row already failed it. A scan that fails or does not finish in 500 pages answers `ERROR` with `scan_failed` or `scan_incomplete`.

**Reading it for the deploy verification.** The agent list check passes when `list-agents` is `PASS`; report `rows` and `notRunnable`. The Code tab check passes when `code-binding` is `PASS`; a sentinel (seeded) agent that names a code file is bound with its object when `byClass.system` shows `boundOk` for it and no `objectMissing`. A `FAIL` names no row: find it by the class and status counts, then read the agent's record with an admin sign-in.

**Escalation.** A `FAIL` that stays after a second invocation goes to the platform on-call engineer with the JSON answer, which holds no tenant content.

<a id="cap-mail-sender-setup"></a>

## Set up the cap-mail sender

The mail broker (`citadel-cap-mail-{env}`, [CAP_MAIL.md](CAP_MAIL.md)) answers `not_configured` and makes no SES call until `CAP_MAIL_FROM_ADDRESS` is set. These steps are done once per environment by the account owner. The stack never creates or verifies an SES identity, and a code change cannot do these steps for you. Replace `{region}`, `{env}` and `example.org` with your values.

1. **Verified domain with DKIM.** Create the domain identity and publish the three DKIM CNAME records it returns:

   ```bash
   aws sesv2 create-email-identity --email-identity example.org --region {region}
   aws sesv2 get-email-identity --email-identity example.org --region {region}
   ```

   Wait until `VerifiedForSendingStatus` is `true` and `DkimAttributes.Status` is `SUCCESS`.

2. **Production access.** A new SES account is in the sandbox, where only verified recipients can be written to. Request production access and wait for the answer:

   ```bash
   aws sesv2 put-account-details --production-access-enabled --mail-type TRANSACTIONAL \
     --website-url https://example.org --use-case-description "<what Citadel agents send and to whom>" --region {region}
   ```

   `aws sesv2 get-account` shows `ProductionAccessEnabled`.

3. **Set the sender and deploy.** Put `CAP_MAIL_FROM_ADDRESS=noreply@example.org` (an address on the verified domain) in `backend/.env` and deploy the arbiter stack through the normal release path. The deploy creates the configuration set `citadel-cap-mail-{env}`, grants the broker `ses:SendEmail` for that one address, and creates the `citadel-cap-mail-bounce-rate-{env}` alarm.

4. **Bounce topic.** Create an SNS topic, subscribe an address that someone reads, let SES publish to it, and send bounce and complaint events from the configuration set to it. The topic policy needs a statement that allows `sns:Publish` to the principal `ses.amazonaws.com`, with the condition `aws:SourceAccount` equal to your account and `aws:SourceArn` equal to `arn:aws:ses:{region}:<account>:configuration-set/citadel-cap-mail-{env}`. Then:

   ```bash
   aws sesv2 create-configuration-set-event-destination --configuration-set-name citadel-cap-mail-{env} \
     --event-destination-name bounces --region {region} \
     --event-destination '{"Enabled":true,"MatchingEventTypes":["BOUNCE","COMPLAINT"],"SnsDestination":{"TopicArn":"<topic arn>"}}'
   ```

5. **Allow recipient domains.** On each `AWS_LAMBDA` integration that names `citadel-cap-mail-{env}`, set `allowedRecipientDomains` in its configuration ([INTEGRATION_SETUP.md](INTEGRATION_SETUP.md)). With no list, no recipient is allowed.

6. **Check.** Send one message from an agent to an allowed address and confirm a `messageId` comes back. To turn mail off again, clear `CAP_MAIL_FROM_ADDRESS` and deploy.

<a id="failed-stack-delete"></a>

## Stack in ROLLBACK_COMPLETE or DELETE_FAILED

This is a procedure, not an alarm. `./deploy.sh` stops with `<stack> is in ROLLBACK_COMPLETE (or DELETE_FAILED) and must be deleted before it can be deployed again` and exits non-zero. It has not deleted anything and has not started `cdk deploy` for that stack (CIT-707). A deploy that carries `--allow-deletions` still stops here; the two flags are separate ([DEPLOYMENT.md, Failed stacks](DEPLOYMENT.md#failed-stacks)).

**Why.** CloudFormation cannot update a stack whose first create rolled back (`ROLLBACK_COMPLETE`) or whose delete failed (`DELETE_FAILED`), so the stack must be deleted first. The delete is destructive and is not in `cdk diff`, so the script asks for its own flag.

**Steps.**

1. Read the resource list `deploy.sh` printed (logical id, type, status, physical id). Anything not `DELETE_COMPLETE` is still there. To list it again:

   ```bash
   aws cloudformation list-stack-resources --stack-name <stack> --region <region> \
     --query "StackResourceSummaries[?ResourceStatus!='DELETE_COMPLETE'].[LogicalResourceId,ResourceType,ResourceStatus,PhysicalResourceId]" --output table
   ```

   The edge stack lives in `us-east-1`; every other stack is in the deploy region.

2. Find why the stack failed: `aws cloudformation describe-stack-events --stack-name <stack> --region <region>` and look for the first `CREATE_FAILED` or `DELETE_FAILED` event. Fix the cause in code or configuration first, or the next create fails the same way.
3. Decide about each remaining resource that has a fixed name (an S3 bucket, a log group, a DynamoDB table, a role). A new create with the same name fails while the old one exists. Empty and delete it by hand if its data is disposable. If it holds data you need, stop and escalate to the stack owner.
4. Re-run the same command with the flag added, for example `./deploy.sh --all --allow-deletions --allow-failed-stack-delete --expect-ref <sha>`. The script deletes the stack, waits for `stack-delete-complete`, then deploys it fresh.
5. If the script reports `delete-stack failed` or `did not finish deleting (stack-delete-complete failed)`, the stack is now `DELETE_FAILED`. Read the `DELETE_FAILED` event for the blocking resource, remove that resource or retain it (`aws cloudformation delete-stack --stack-name <stack> --retain-resources <logical-id>`, only for a resource you accept to leave behind), then run step 4 again.

**What this does not do.** It does not touch stacks in any other state, and it does not delete a stack that is healthy; a normal stack deletion remains the `cdk diff` deletion gate and `--allow-deletions`.

Escalation: a `DELETE_FAILED` stack that holds a datastore, a bucket with data or a KMS key goes to the stack owner before anything is retained or removed.
