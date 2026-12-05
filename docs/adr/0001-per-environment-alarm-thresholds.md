# ADR 0001: Per-environment alarm thresholds, and how to recalibrate them

> **Superseded by [0002](0002-shared-environment-classifier.md) (decision 1).** Which environment names get the `prod` set is now decided by the shared classifier. The other decisions below stand.

- **Status:** Accepted. Records the thresholds merged in PR #822 (CIT-565) and the recalibration rule. Supersede it with a new ADR when a threshold changes.
- **Date:** 2026-12-04
- **Scope:** the five platform-health alarms whose thresholds are per-environment settings in `backend/lib/alarm-thresholds.ts`: `citadel-workflow-node-failure`, `citadel-workflow-queue-wait`, `citadel-appsync-5xx`, `citadel-dlq-not-empty` and `citadel-dlq-not-empty-shared`.

## Context

The four platform-health thresholds were dev-calibrated constants written next to each alarm in `backend/lib/telemetry-stack.ts`, so a production environment alarmed on development numbers. A single failed node or one burst of 5XX responses is routine at production volume and should not page an on-call engineer, while a long queue wait or any message in a dead-letter queue is a user-visible or lost-work condition in every environment.

No production or pilot traffic exists yet. The only measured data is 14 days of dev metrics, summarised in [../ALARM_THRESHOLD_BASELINE.md](../ALARM_THRESHOLD_BASELINE.md). It is too thin to calibrate against: one failed node, queue wait recorded in 2 of 4032 periods, and zero 5XX responses.

## Decision

1. **Two threshold sets, chosen by environment name at synth time.** `prod` for `staging` and for `prod`, `production` or `prd` on their own or followed by `-`, `_`, `.` or a digit; `dev` for everything else. `ALARM_THRESHOLD_PROFILE=dev|prod` forces a set; any other value fails the synth.
2. **The values** (5 minute periods; "n of m" is datapoints to alarm of evaluation periods):

   | Alarm | Dev | Prod |
   |---|---|---|
   | node failure, per period | ≥ 1, 1 of 3 | ≥ 3, 1 of 3 |
   | queue wait, maximum | > 30000 ms, 3 of 3 | > 30000 ms, 3 of 3 |
   | AppSync 5XX, per period | ≥ 5, 1 of 1 | ≥ 10, 2 of 2 |
   | DLQ visible messages, summed | ≥ 1, 1 of 1 | ≥ 1, 1 of 1 |

   The prod set is less twitchy for node failures and 5XX responses. It keeps the queue-wait bound and "any message in a DLQ" as they were.
3. **The prod numbers are reasoned starting values, not calibrated ones.** They were chosen before real traffic existed.
4. **Composite alarms are roll-ups without actions.** `citadel-slo-<subsystem>-<env>` (workflow, api, cost, governance) is in ALARM while any member is, and appears on the platform-health dashboard. Members already notify the alarm topic, so a composite that notified too would send two messages per incident. A composite that pages while its members only open a ticket needs a second SNS topic. That is a separate decision and is not taken here.
5. **No threshold changes follow from the dev baseline.** See the baseline document: its numbers neither support nor contradict the prod set.

## Consequences

- Production alarms no longer inherit dev numbers.
- A threshold change is a four-part edit: `backend/lib/alarm-thresholds.ts`, `backend/test/alarm-thresholds.test.ts`, the table in [../OBSERVABILITY.md](../OBSERVABILITY.md#alarm-thresholds-per-environment), and a new ADR. The tests fail if the code and the table disagree.
- Until pilot traffic is measured, a quiet prod alarm means little: it may be quiet because traffic is low.
- Alarm delivery is configured separately (`ALARM_DELIVERY`); thresholds do nothing for an alarm no one receives.

## Alternatives considered

- **Keep one set.** Rejected: it pages production on noise or leaves dev silent, depending on which set wins.
- **Calibrate from the dev baseline now.** Rejected: the data cannot support it.
- **Composite alarms with a paging action on the existing topic.** Rejected: duplicates every member notification. A second topic is needed first.

## How to recalibrate

Do this when an environment has served real traffic for at least 14 days (pilot, or representative staging).

1. **Take the baseline.** For each alarm, read the metric, dimensions, period and statistic from `aws cloudwatch describe-alarms`, then pull 14 days with `aws cloudwatch get-metric-statistics`. `GetMetricStatistics` returns at most 1440 datapoints per call, so split a 5 minute window into calls of 4 days or less; sum or maximise across dimension sets the way the alarm expression does. The method is written out in [../ALARM_THRESHOLD_BASELINE.md](../ALARM_THRESHOLD_BASELINE.md#repeating-it).
2. **Record numbers only** in a new baseline document: per-period p50, p90, p99 and maximum, the number of periods with data, the number of periods and episodes that would breach the current rule, and the longest unbroken breach. Include no workflow, agent, queue or account identifiers.
3. **Check the data is enough.** If an alarm has data in very few periods (the dev baseline had 2 of 4032 for queue wait) or the metric is zero nearly everywhere, keep the current threshold and say why. A threshold set from a handful of datapoints is a guess.
4. **Choose a multiplier per alarm** and state it with its reason: threshold = baseline p99 × multiplier for a count or a duration. Queue wait tolerates less headroom than cost drift. A binary alarm (any message in a DLQ) stays binary.
5. **Check the effect on the data you pulled.** Count the episodes the new rule would have raised over the same 14 days. More than a few a week means it is too sensitive to page on; none, with known incidents in the window, means it is too loose.
6. **Make the change in one commit:** `backend/lib/alarm-thresholds.ts`, `backend/test/alarm-thresholds.test.ts`, the table in `docs/OBSERVABILITY.md`, the new baseline document, and an ADR numbered after this one that names this ADR as superseded for the values it changes.
7. **Re-run the same pull 14 days after the deploy.** If the alarm never fired and never would have, or fired every day, revisit step 4.
