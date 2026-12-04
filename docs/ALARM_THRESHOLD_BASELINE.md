# Alarm threshold baseline (dev, 14 days)

> **Taken:** 2026-12-04, window ending 13:38 UTC, 14 days. **Environment:** `dev`, one AWS region. **Traffic:** development use, not pilot traffic. **Method:** read-only. `cloudwatch:ListMetrics` to enumerate dimension sets and `cloudwatch:GetMetricStatistics` for the numbers, plus `cloudwatch:DescribeAlarmHistory` for the state-change counts. Nothing was written. The document holds numbers only: no queue, workflow, agent or account identifiers.

This is the baseline that [OBSERVABILITY.md](OBSERVABILITY.md#tuning-path-binding-procedure-not-a-one-time-calibration) asks for in step 2, taken from the one environment that has data. Read the first section before using any number: dev traffic is too thin to set production thresholds, and the decision recorded in [adr/0001-per-environment-alarm-thresholds.md](adr/0001-per-environment-alarm-thresholds.md) is to keep the thresholds as they are until pilot traffic exists.

## What the data can and cannot support

- **A1 node failures and A2 queue wait have almost no data.** One failed node in 14 days, and queue wait was recorded in 2 of 4032 five-minute periods. A p99 of two datapoints is not a baseline.
- **A3 AppSync 5XX is a real zero.** The metric had data in 2560 of 4032 periods and the sum over the window is 0. A zero baseline says nothing about where a production threshold belongs.
- **A4 and A4b DLQ depth are the only alarms with a large dev signal**, and the signal is messages left in dead-letter queues, not traffic volume.
- **A6 cost drift has one datapoint and A7 eval drift has none**, so neither can be calibrated here.

## Observed values

Periods are 5 minutes (4032 in 14 days) unless stated. "Alarm rule" is the rule the dev alarm evaluates today; the prod column is the profile in `backend/lib/alarm-thresholds.ts`.

| # | Alarm | Dev rule | Prod rule | Observed over 14 days |
|---|---|---|---|---|
| A1 | `citadel-workflow-node-failure` | ≥ 1 in any 1 of 3 periods | ≥ 3 in any 1 of 3 periods | 1 failure in total, in 1 period. Periods with 1 or more: 1. Periods with 3 or more: 0. Maximum in a period: 1. Episodes under the dev rule: 1. Under the prod rule: 0. |
| A2 | `citadel-workflow-queue-wait` | > 30000 ms in 3 of 3 periods | same | Data in 2 of 4032 periods. Per-period maximum: p50 3300 ms, p90 3447 ms, p99 3447 ms, maximum 3447 ms. Periods above 30000 ms: 0. |
| A3 | `citadel-appsync-5xx` | ≥ 5 in 1 period | ≥ 10 in 2 of 2 periods | Data in 2560 of 4032 periods. Total 5XX responses: 0. Maximum in a period: 0. |
| A4 | `citadel-dlq-not-empty` (7 queues) | sum of visible messages ≥ 1 | same | Data in 3296 periods. Periods with 1 or more: 1916 (47.5%). Longest unbroken run: 1914 periods (6.6 days). Maximum summed depth: 109. Episodes: 2. |
| A4b | `citadel-dlq-not-empty-shared` (7 queues) | sum of visible messages ≥ 1 | same | Data in 2993 periods. Periods with 1 or more: 1030 (25.5%). Longest unbroken run: 1030 periods (3.6 days). Maximum summed depth: 6. Episodes: 1. |
| A5 | `citadel-cost-reconciler-stalled` | < 1 window per hour, 3 of 3 hours, missing data breaches | same | 336 of 336 hourly periods had data. Hours with fewer than 1 window: 0. |
| A6 | `citadel-cost-drift-high` | maximum drift > 25% for 3 of 3 hours | same | 1 datapoint in 336 hours: 0.0%. |
| A7 | `citadel-eval-drift` | maximum delta > 0.15 for 3 of 3 hours | same | No datapoints in 336 hours. |
| A8 | `citadel-role-gate-mode-unresolved` | ≥ 1 in 1 period | same | Total unresolved reads: 0. |
| A9 | `citadel-apps-meta-reconciler` | refused + errors ≥ 1 in a 6 hour period | same | Datapoints in 7 six-hour periods. Refused plus errors, summed: 31. |

Alarm state changes recorded for the same 14 days: `citadel-dlq-not-empty` 1 to ALARM and 2 back to OK, `citadel-dlq-not-empty-shared` 1 back to OK, `citadel-apps-meta-reconciler` 1 to ALARM and 1 back to OK, `citadel-workflow-node-failure` none.

## What follows from the numbers

1. **No threshold changes.** Every observed value of A1 to A3 sits below both the dev and the prod rule except the single A1 failure, which only the dev rule would alarm on. That agrees with the reason the prod set is less twitchy, and it is a sample of one.
2. **A4 and A4b alarm on a state that stayed true for days.** In dev, messages sat in dead-letter queues for 6.6 days (A4) and 3.6 days (A4b) without being redriven. The threshold is not at fault; a redrive habit is missing. See [runbooks/DLQ_REDRIVE.md](runbooks/DLQ_REDRIVE.md).
3. **A9 saw 31 refused or errored records in 7 runs.** Its triage is in [RUNBOOKS.md](RUNBOOKS.md#citadel-apps-meta-reconciler).
4. **Open question, not explained here:** the 1 failed node (A1) is in the metric but `citadel-workflow-node-failure` has no state change in its history for the same window. Check whether the failure fell in a period the alarm evaluated before relying on A1 to page.

## Repeating it

The numbers are reproducible with read-only calls. For each alarm, take the metric and dimensions from `aws cloudwatch describe-alarms --alarm-names <name>` and run `aws cloudwatch get-metric-statistics` over the window with the alarm's period and statistic (5 minute `Sum` for A1 and A3, 5 minute `Maximum` for A2, A4 and A4b, hourly `Sum` or `Maximum` for A5 to A7, 6 hour `Sum` for A9). `GetMetricStatistics` returns at most 1440 datapoints per call, so split a 14 day window of 5 minute periods into calls of 4 days or less. A1, A2, A4 and A4b span several dimension sets: list them with `aws cloudwatch list-metrics`, then take the sum (A1, A4, A4b) or the maximum (A2) across the sets for each period, which is what the alarm expression does. A missing datapoint counts as 0 for the count alarms and as a breach for A5.
